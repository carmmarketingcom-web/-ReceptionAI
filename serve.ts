// Production server — AI Receptionist
// Auto-load .env file (Bun v1.3 does not support process.loadEnvFile)
try { const envContent = await (await import("fs")).promises.readFile(".env", "utf-8"); for (const line of envContent.split("\n")) { const idx = line.indexOf("="); if (idx > 0 && !line.startsWith("#")) { const key = line.slice(0, idx).trim(); const val = line.slice(idx + 1).trim(); if (key && !process.env[key]) process.env[key] = val; } } } catch {}
// Security: fail fast if JWT_SECRET is missing/short (never sign with a weak/fallback secret)
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error("[FATAL] JWT_SECRET is missing or shorter than 32 chars. Refusing to start: auth tokens must never use a weak/fallback secret.");
  process.exit(1);
}
import handler from "./dist/server/server.js";
import { neon } from "@neondatabase/serverless";
import { buildOrgHealth, normalizeOrgHealth } from "./src/lib/org-health";
import { sumAiMinutes } from "./src/lib/ai-minutes";
import { resolvePublicBookingOrg, BOOKING_FALLBACK, type PublicBookingOrg } from "./src/lib/public-booking-org";
import { buildCallOutcomes } from "./src/lib/call-outcomes";
import { getBillingManage, cancelSubscription, resumeSubscription } from "./src/lib/billing-controls";
import {
  processCancellationLifecycle,
  ensureLifecycleTables,
  readNumberDisposition,
  cancellationEmail,
  OUT_OF_SERVICE_EN,
  OUT_OF_SERVICE_ES,
} from "./src/lib/cancellation";
import { createHmac, timingSafeEqual } from "node:crypto";

const PORT = parseInt(process.env.PORT || "3000");
const HOST = "0.0.0.0";
const CLIENT_DIR = `${import.meta.dir}/dist/client`;

// ── Gemini ───────────────────────────────────────────────────────────────────
async function aiRespond(userText: string): Promise<string> {
  try {
    const apiKey = process.env.GEMINI_API_KEY || "";
    if (!apiKey) return "";
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${apiKey}`,
      {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: "You are a professional AI receptionist. Keep responses BRIEF (1-2 sentences). Be friendly." }] },
          contents: [{ role: "user", parts: [{ text: userText }] }],
          generationConfig: { maxOutputTokens: 1024, temperature: 0.7 },
        }),
      }
    );
    const data = await res.json() as any;
    return data.candidates?.[0]?.content?.parts?.[0]?.text || "";
  } catch { return ""; }
}

// ── Telnyx API ───────────────────────────────────────────────────────────────
const TELNYX = "https://api.telnyx.com/v2";
const TELNYX_CONNECTION_ID = process.env.TELNYX_CONNECTION_ID || "";
function th() { return { Authorization: `Bearer ${process.env.TELNYX_API_KEY || ""}`, "Content-Type": "application/json" }; }

// The longer beat between "here is the menu" and the first option. Declared up here because
// DEMO_EN is a module-level initialiser that references it (a `const` declared further down
// would be in its temporal dead zone and crash the process at boot — caught by the call sim).
const OPTION_PAUSE = 500;

// ── Database-driven org lookup by phone number ────────────────────────────
async function getOrgByPhoneNumber(phoneNumber: string): Promise<{ name: string; orgId: string } | null> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return null;
  try {
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT o.name, o.id as org_id
      FROM phone_numbers pn
      JOIN organizations o ON o.id = pn.organization_id
      WHERE pn.phone_number = ${phoneNumber}
        AND pn.is_active = true
      LIMIT 1
    `;
    if (rows[0]) return { name: rows[0].name as string, orgId: rows[0].org_id as string };
    return null;
  } catch (err) {
    console.error("[DB] phone lookup failed:", String(err).slice(0, 100));
    return null;
  }
}

// ── Demo line (owner directive 2026-10-29) ───────────────────────────────────
// The public demo number is a REAL phone_numbers row (registered to Carm Marketing LLC,
// is_active = true), so `getOrgByPhoneNumber()` returns an org for it and the old `isDemo = !org`
// was false on every real demo call: DEMO_EN/DEMO_ES and their disclosures were dead code in
// production and a caller on the demo line heard the business greeting as "Carm Marketing LLC".
// The demo line is therefore recognised by the number that was dialled — independent of the DB
// mapping — and a customer's own line can never match it. DEMO_PHONE_NUMBER overrides the number
// without a deploy; an unparseable value disables demo detection rather than matching everything.
const DEMO_BRAND_NAME = "ReceptionAI";
function normalizeE164(raw: string): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return `+${digits}`;
}
const DEMO_PHONE_NUMBER = normalizeE164(process.env.DEMO_PHONE_NUMBER || "+17279667556");
function isDemoPhoneNumber(toNumber: string): boolean {
  const dialed = normalizeE164(toNumber);
  if (!dialed || !DEMO_PHONE_NUMBER) return false;
  return dialed === DEMO_PHONE_NUMBER;
}
// ── Greeting (owner-approved wording, 2026-10-29) ────────────────────────────
// The English greeting is the owner's verbatim script: warm welcome, "24/7 virtual receptionist,
// and we can help you right now", then the menu instruction, then ONE OPTION PER UTTERANCE. The
// old line spliced five options into one comma run — with a neural voice that reads as a single
// rushed breath, which is exactly the owner's complaint. The DTMF mapping is unchanged
// (1 appointments, 2 services, 3 team member, 4 reschedule, 5 availability, 9 voicemail), and
// the owner-rejected phrase "we're busy helping other clients" appears nowhere.
// Returns a list so the caller can speak it with real beats between ideas (see speakLines).
// Spanish used to return one run-on sentence; since 2026-10-29 it returns the same LIST shape
// as English (see ES_GREETING_BODY) so each option gets its own utterance and its own beat.
// The Spanish menu, one option per utterance (2026-10-29). Same options as English — including
// leave a message (9) and talk to a real person (3, the owner-transfer path) — because Spanish
// used to be a single run-on sentence and a caller could not tell what the menu actually offered.
// Declared here, above buildGreetingLines, because OPTION_PAUSE must already be initialised (the
// 2026-10-29 boot-crash lesson: a module-level initialiser reading a later const is a TDZ crash).
const ES_GREETING_BODY: SpokenLine[] = [
  `Le atiende nuestro recepcionista virtual, disponible las 24 horas, y podemos ayudarle ahora mismo.`,
  `Elija una opción del menú para que le dirijamos a la persona correcta.`,
  { pauseMs: OPTION_PAUSE },
  `Presione 1 para citas.`,
  `Presione 2 para servicios.`,
  `Presione 3 para hablar con una persona.`,
  `Presione 4 para reprogramar.`,
  `Presione 5 para disponibilidad.`,
  `O presione 9 para dejar un mensaje.`,
];
// The English menu body, ONE OPTION PER UTTERANCE. Shared verbatim by the first-time and the
// returning greeting so the two can never drift apart again: until 2026-10-29 the returning
// branch replaced this whole list with one line offering only 1, 2 and 3, which made press 4
// (reschedule), 5 (availability) and 9 (leave a message) unreachable for any caller with a saved
// name — the owner's "what you are setting up is not showing when I call" report. The wording
// below is the owner-approved body from 2026-10-29 and is unchanged; only the opening line
// differs between a first-time and a returning caller.
const EN_GREETING_BODY: SpokenLine[] = [
  `You've reached our 24/7 virtual receptionist, and we can help you right now.`,
  `Please choose from the menu so we can get you to the right person faster.`,
  { pauseMs: OPTION_PAUSE },
  `Press 1 for appointments.`,
  `Press 2 for services.`,
  `Press 3 for a team member.`,
  `Press 4 to reschedule.`,
  `Press 5 for availability.`,
  `Or press 9 to leave a message.`,
];
// Names the system itself writes into a contact record. Reading one aloud is a bug, not a
// greeting: production evidence 2026-10-29 — the owner's own cell is stored as contact "Caller"
// with 18 calls, so he heard "Welcome back, Caller!" when he called his own demo line.
const PLACEHOLDER_NAMES = ["caller", "unknown", "guest", "customer", "test"];
function isPlaceholderName(name: string | null | undefined, orgName?: string | null): boolean {
  const n = String(name || "").trim().toLowerCase();
  if (!n) return true; // an empty name is not a name
  if (PLACEHOLDER_NAMES.includes(n)) return true;
  const org = String(orgName || "").trim().toLowerCase();
  return org.length > 0 && n === org; // the business name is not the caller's name
}
// A caller is greeted by name only when we know a REAL name AND they have really called before.
// The call site used to force previousVisits: 1 whenever any first name existed, so the repeat
// branch always won — no business name, and a placeholder read aloud.
function returningCallerName(cs: { callerFirstName?: string; previousVisits?: number }, orgName: string): string | null {
  const name = String(cs.callerFirstName || "").trim();
  if (!name) return null;
  if (isPlaceholderName(name, orgName)) return null;
  if ((cs.previousVisits || 0) < 1) return null;
  return name;
}
// The caller context the greeting is built from — the REAL visit count, never a forced 1.
function callerContextFor(cs: { callerFirstName?: string; previousVisits?: number }): CallerContext | undefined {
  if (!cs.callerFirstName) return undefined;
  return { firstName: cs.callerFirstName, previousVisits: cs.previousVisits || 0 } as CallerContext;
}
function buildGreetingLines(orgName: string, lang: string, callerContext?: CallerContext): SpokenLine[] {
  const es = lang === "es";
  // Owner-approved copy (2026-10-29, ratified): first-time "Welcome, and thank you for calling
  // {Business}!"; returning "Welcome back, {FirstName}! Thank you for calling {Business}." —
  // each followed by the COMPLETE menu, one option per utterance, same beats as before.
  const backName = callerContext && callerContext.previousVisits > 0
    && !isPlaceholderName(callerContext.firstName, orgName)
    ? String(callerContext.firstName).trim()
    : "";
  if (backName) {
    return es
      ? [`¡Bienvenido de nuevo, ${backName}! Gracias por llamar a ${orgName}.`, ...ES_GREETING_BODY]
      : [`Welcome back, ${backName}! Thank you for calling ${orgName}.`, ...EN_GREETING_BODY];
  }
  return es
    ? [`Hola, y gracias por llamar a ${orgName}.`, ...ES_GREETING_BODY]
    : [`Welcome, and thank you for calling ${orgName}!`, ...EN_GREETING_BODY];
}
interface CallerContext {
  firstName?: string;
  lastName?: string;
  preferredLanguage?: string;
  previousVisits: number;
  lastCallDaysAgo?: number;
  lastService?: string;
  contactId?: string;
}

// ── Caller history lookup ─────────────────────────────────────────────────
async function lookupCallerHistory(phoneNumber: string, orgId: string): Promise<CallerContext | null> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return null;
  try {
    const sql = neon(dbUrl);

    // Look up contact by phone number within the org
    const contacts = await sql`
      SELECT id, first_name, last_name, preferred_language, last_contacted_at
      FROM contacts
      WHERE phone = ${phoneNumber}
        AND organization_id = ${orgId}
      ORDER BY last_contacted_at DESC NULLS LAST
      LIMIT 1
    `;

    // Count previous conversations
    const countRows = await sql`
      SELECT COUNT(*) as total
      FROM conversations
      WHERE organization_id = ${orgId}
        AND EXISTS (
          SELECT 1 FROM contacts c
          WHERE c.id = conversations.contact_id
            AND c.phone = ${phoneNumber}
        )
    `;
    const previousVisits = Number(countRows[0]?.total || 0);

    // Get the last service from conversations/messages
    const lastServiceRows = await sql`
      SELECT c.id as conversation_id, m.content, c.started_at
      FROM conversations c
      JOIN contacts ct ON ct.id = c.contact_id
      LEFT JOIN messages m ON m.conversation_id = c.id
      WHERE ct.phone = ${phoneNumber}
        AND c.organization_id = ${orgId}
      ORDER BY c.started_at DESC
      LIMIT 1
    `;

    let lastService: string | undefined;
    let lastCallDaysAgo: number | undefined;

    if (lastServiceRows[0]) {
      // Try to extract service name from the conversation subject or messages
      // Check if any appointment was booked from this conversation
      const aptRows = await sql`
        SELECT title FROM appointments
        WHERE conversation_id = ${lastServiceRows[0].conversation_id}
        LIMIT 1
      `;
      if (aptRows[0]?.title) {
        lastService = aptRows[0].title as string;
      }

      // Calculate days since last call
      if (lastServiceRows[0].started_at) {
        const lastCall = new Date(lastServiceRows[0].started_at as string);
        const now = new Date();
        lastCallDaysAgo = Math.floor((now.getTime() - lastCall.getTime()) / (1000 * 60 * 60 * 24));
      }
    }

    const contact = contacts[0];
    if (!contact && previousVisits === 0) return null;

    return {
      firstName: contact?.first_name || undefined,
      lastName: contact?.last_name || undefined,
      preferredLanguage: contact?.preferred_language || undefined,
      previousVisits: previousVisits || (contact ? 1 : 0),
      lastCallDaysAgo,
      lastService,
      contactId: contact?.id || undefined,
    };
  } catch (err) {
    console.error("[DB] caller lookup failed:", String(err).slice(0, 100));
    return null;
  }
}

// ── Save caller history after call ────────────────────────────────────────
async function saveCallerHistory(cs: CallState): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl || !cs.orgId) return;
  try {
    const sql = neon(dbUrl);

    // Upsert contact
    const existingContact = await sql`
      SELECT id FROM contacts
      WHERE phone = ${cs.callerNumber}
        AND organization_id = ${cs.orgId}
      LIMIT 1
    `;

    let contactId: string;
    if (existingContact[0]) {
      contactId = existingContact[0].id as string;
      await sql`
        UPDATE contacts
        SET last_contacted_at = NOW(), updated_at = NOW()
        WHERE id = ${contactId}
      `;
    } else {
      const newId = crypto.randomUUID();
      contactId = newId;
      await sql`
        INSERT INTO contacts (id, organization_id, phone, last_contacted_at)
        VALUES (${newId}, ${cs.orgId}, ${cs.callerNumber}, NOW())
      `;
    }

    // Resolve the dialed line so per-line analytics work (best effort — never blocks the call record)
    let phoneNumberId: string | null = null;
    try {
      const pnRows = await sql`
        SELECT id FROM phone_numbers
        WHERE phone_number = ${cs.toNumber}
          AND is_active = true
        LIMIT 1
      `;
      phoneNumberId = (pnRows[0]?.id as string) || null;
    } catch (err) {
      console.warn("[DB] phone number lookup failed (analytics only):", String(err).slice(0, 100));
    }

    // Outcome wording is identical to buildCallSummary() and the hangup summary, so the
    // owner's SMS text and the database row can never disagree. Phase 2 unifies them.
    const outcome = cs.appointmentBooked ? "Appointment booked"
      : cs.requestedCallback ? "Requested owner callback"
      : cs.appointmentIntent ? "Appointment interest" : "General inquiry";
    // Status is derived from what actually happened, never hardcoded: a booking is a normal
    // completion, an owner transfer and a voicemail are their own outcomes, and "missed" means
    // the caller never engaged at all (no language choice, no DTMF) — the same heuristic the
    // missed-call auto-callback uses.
    const status = cs.appointmentBooked ? 'ended'
      : cs.transferred ? 'transferred'
      : cs.voicemail ? 'voicemail'
      : !cs.answered && cs.dtmfHistory.length === 0 ? 'missed'
      : 'ended';
    const endedAt = new Date();
    const metadata = JSON.stringify({
      outcome,
      appointmentBooked: cs.appointmentBooked,
      appointmentIntent: cs.appointmentIntent,
      requestedCallback: cs.requestedCallback,
      transferred: cs.transferred,
      answered: cs.answered,
      dtmf: cs.dtmfHistory,
      language: cs.language,
    });

    // The conversation row already exists — it was created when the call was ANSWERED
    // (ensureCallConversation). Finish it in place so one call stays one conversation row and
    // any recording written mid-call keeps a valid parent. The INSERT is only the fallback for
    // a call whose create-at-answer write never landed (server restart mid-call, or a call that
    // started before this deploy).
    await cs.convReady?.catch(() => {});
    let conversationId: string | null = cs.conversationId || null;
    if (!conversationId) {
      const existing = await sql`
        SELECT id FROM conversations
        WHERE organization_id = ${cs.orgId} AND twilio_call_sid = ${cs.callControlId || null}
        ORDER BY created_at DESC LIMIT 1
      `;
      conversationId = (existing[0]?.id as string) || null;
    }
    // `status` and `ended_at` are written in the SAME statement, always. AI-minutes are
    // derived from ended_at - started_at, so a conversation that reads as finished but has no
    // finish time silently contributes nothing. Every terminal status this function can pick
    // ('ended', 'missed', 'voicemail', 'transferred') gets the same finish stamp.
    if (conversationId) {
      const finished = await sql`
        UPDATE conversations SET
          contact_id = ${contactId},
          phone_number_id = ${phoneNumberId},
          status = ${status}::conversation_status,
          ended_at = ${endedAt.toISOString()},
          escalated_to_human = ${cs.transferred},
          escalated_at = ${cs.transferred ? endedAt.toISOString() : null},
          is_demo = ${cs.isDemo === true},
          metadata = ${metadata}::jsonb,
          updated_at = NOW()
        WHERE id = ${conversationId}
        RETURNING id
      `;
      // A stale conversation id (row gone, or written by an older process) must not swallow
      // the call: fall through to the INSERT so a finished conversation WITH ended_at exists.
      if (!finished[0]) conversationId = null;
    }
    if (!conversationId) {
      conversationId = crypto.randomUUID();
      await sql`
        INSERT INTO conversations
          (id, organization_id, contact_id, phone_number_id, type, status, direction,
           twilio_call_sid, started_at, ended_at, escalated_to_human, escalated_at, is_demo, metadata)
        VALUES
          (${conversationId}, ${cs.orgId}, ${contactId}, ${phoneNumberId}, 'call', ${status}::conversation_status, 'inbound',
           ${cs.callControlId || null}, ${cs.startTime.toISOString()}, ${endedAt.toISOString()},
           ${cs.transferred}, ${cs.transferred ? endedAt.toISOString() : null}, ${cs.isDemo === true}, ${metadata}::jsonb)
      `;
    }
    cs.conversationId = conversationId;

    // Missed calls get their own row (this table had no writer before). missed_calls has a
    // single timestamp column (created_at), so the call start goes there and the elapsed
    // time is kept in ring_duration_seconds.
    if (status === 'missed') {
      const durationSeconds = Math.max(0, Math.round((endedAt.getTime() - cs.startTime.getTime()) / 1000));
      await sql`
        INSERT INTO missed_calls
          (id, organization_id, phone_number_id, contact_id, caller_number, caller_name,
           twilio_call_sid, ring_duration_seconds, callback_requested, created_at, is_demo)
        VALUES
          (${crypto.randomUUID()}, ${cs.orgId}, ${phoneNumberId}, ${contactId}, ${cs.callerNumber},
           ${cs.callerFirstName || null}, ${cs.callControlId || null}, ${durationSeconds},
           ${cs.requestedCallback}, ${cs.startTime.toISOString()}, ${cs.isDemo === true})
      `;
    }

    // If DTMF was pressed, record it as a message
    if (cs.dtmfHistory.length > 0) {
      const dtmfContent = `DTMF pressed: ${cs.dtmfHistory.join(' → ')}`;
      await sql`
        INSERT INTO messages (id, conversation_id, organization_id, role, content, content_type)
        VALUES (${crypto.randomUUID()}, ${conversationId}, ${cs.orgId}, 'user', ${dtmfContent}, 'text')
      `;
    }

    console.log(`[DB] Saved call history: ${cs.callerNumber} → contact ${contactId.slice(0, 8)}, conv ${conversationId.slice(0, 8)}`);
  } catch (err) {
    console.error("[DB] save call history failed:", String(err).slice(0, 100));
  }
}

function buildShortPrompt(lang: string): string {
  return lang === "es"
    ? `Presione 1 para citas, 2 para servicios, 3 para hablar con alguien, 4 para reprogramar, 5 para disponibilidad, o 9 para dejar un mensaje.`
    : `Press 1 for appointments, 2 for services, 3 for a team member, 4 to reschedule, 5 for availability, or 9 to leave a message.`;
}

// ── Demo-line English script (owner report 2026-10-28) ─────────────────────
// The demo number is the product's shop window, so the English side is written the way a
// calm human receptionist talks: one idea per utterance, the option list ONCE per prompt,
// and every natural ending says plainly that this was a demo. Spanish mirrors it (DEMO_ES).
// The first line is issued on its own with stop:"all" (to clear the Spanish language prompt),
// so it lives in a named constant rather than being index-0 of a mixed list.
const DEMO_GREETING_OPENER = "Thanks for calling ReceptionAI!";
const DEMO_EN: Record<string, SpokenLine[]> = {
  // Owner-approved demo greeting (2026-10-29): same warmth as the business line, same honesty,
  // one option per utterance, and a real beat before the menu. Demo disclosure still plays on
  // every ending (see book/pricing/transfer/closing/voicemail below).
  greeting: [
    DEMO_GREETING_OPENER,
    "You've reached our 24/7 virtual receptionist, and we can help you right now.",
    "Please choose from the menu so we can get you to the right person faster.",
    { pauseMs: OPTION_PAUSE },
    "Press 1 to see how the booking works.",
    "Press 2 for pricing.",
    "Or press 3 to talk to a person.",
  ],
  book: [
    "Perfect.",
    "In a live account, this is where I'd check the calendar and hold a real appointment for you.",
    "Then I'd text you the confirmation.",
    "You're on our demo line right now, so nothing gets booked today.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to get started.",
    "Thanks for calling!",
  ],
  pricing: [
    "Happy to help with that.",
    "Starter is $99 a month, Growth is $199, and Scale is $399.",
    "Every plan is month to month, so there's no contract and you can cancel any time.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to compare the plans, or press 3 for our team.",
  ],
  transfer: [
    "Of course.",
    "In a live account, I'd put you straight through to the team right now.",
    "And I'd text them your number if nobody picked up.",
    "This is the demo line, so there's nobody on the other end today.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to have this answering your own calls.",
    "Thanks for calling!",
  ],
  reschedule: [
    "Of course.",
    "In a live account, I'd look up the appointment under your number and move it in a few seconds.",
    "You're on the demo line, so there's nothing to look up today.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to get started.",
  ],
  hours: [
    "In a live account, I'd read the calendar live and offer you the next open times, usually within seconds.",
    "The demo line doesn't have a calendar behind it, so there's nothing real to offer you here.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to see it running for your business.",
  ],
  notHeard: [
    "Sorry, I didn't catch that.",
    { pauseMs: OPTION_PAUSE },
    "Press 1 to see how the booking works.",
    "Press 2 for pricing.",
    "Or press 3 to talk to a person.",
  ],
  nudge: [
    "Take your time.",
    { pauseMs: OPTION_PAUSE },
    "Press 1 to see how the booking works.",
    "Press 2 for pricing.",
    "Or press 3 to talk to a person.",
  ],
  closing: [
    "No problem, I'll let you go.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to have it answering your own calls.",
    "Thanks for calling, and have a great day!",
  ],
  voicemail: [
    "Thanks, I've got your message.",
    "Just so you know, this is the demo line, so nothing was saved. On your own line, that message lands in your dashboard and in your inbox.",
    "That was a live example of how your own business will sound with ReceptionAI.",
    "Visit receptionai.store to have this answering your own calls.",
    "Goodbye!",
  ],
};

// ── Demo-line Spanish script (2026-10-29 — parity with DEMO_EN) ──────────────
// The Spanish demo menu used to be ONE flat 40-word line offering three options, and a caller who
// pressed 4 was answered in English. It now mirrors the English demo line: the four things a
// caller can actually do here (see the booking demo, hear pricing, talk to a person, leave a
// message), one idea per utterance, a real beat before the option list, and a demo disclosure in
// Spanish on every ending. The DTMF mapping is identical to English.
const DEMO_ES_OPENER = "Hola, y gracias por llamar a ReceptionAI.";
const DEMO_ES: Record<string, SpokenLine[]> = {
  greeting: [
    DEMO_ES_OPENER,
    "Se ha comunicado con nuestro recepcionista virtual, disponible las 24 horas, y podemos ayudarle ahora mismo.",
    "Elija una opción del menú para que le dirijamos a la persona correcta.",
    { pauseMs: OPTION_PAUSE },
    "Presione 1 para ver cómo funciona el agendamiento.",
    "Presione 2 para información de precios.",
    "Presione 3 para hablar con una persona.",
    "O presione 9 para dejar un mensaje.",
  ],
  book: [
    "Perfecto.",
    "En una cuenta real, aquí revisaría el calendario y le reservaría una cita de verdad.",
    "Después le enviaría la confirmación por mensaje de texto.",
    "Ahora mismo está en nuestra línea de demostración, así que hoy no se reserva nada.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para comenzar.",
    "¡Gracias por llamar!",
  ],
  pricing: [
    "Con gusto le ayudo con eso.",
    "Starter cuesta 99 dólares al mes, Growth 199, y Scale 399.",
    "Todos los planes son mes a mes, así que no hay contrato y puede cancelar cuando quiera.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para comparar los planes, o presione 3 para hablar con una persona.",
  ],
  transfer: [
    "Claro que sí.",
    "En una cuenta real, le comunicaría ahora mismo con una persona del equipo.",
    "Y si nadie contestara, les enviaría su número por mensaje de texto.",
    "Esta es la línea de demostración, así que hoy no hay nadie del otro lado.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para que esto conteste sus propias llamadas.",
    "¡Gracias por llamar!",
  ],
  reschedule: [
    "Claro que sí.",
    "En una cuenta real, buscaría su cita con su número y la movería en unos segundos.",
    "Está en la línea de demostración, así que hoy no hay nada que buscar.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para comenzar.",
  ],
  hours: [
    "En una cuenta real, revisaría el calendario en vivo y le ofrecería los próximos horarios disponibles, normalmente en segundos.",
    "La línea de demostración no tiene un calendario detrás, así que aquí no hay horarios reales que ofrecerle.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para verlo funcionando para su negocio.",
  ],
  notHeard: [
    "Disculpe, no le entendí.",
    { pauseMs: OPTION_PAUSE },
    "Presione 1 para ver cómo funciona el agendamiento.",
    "Presione 2 para información de precios.",
    "Presione 3 para hablar con una persona.",
    "O presione 9 para dejar un mensaje.",
  ],
  nudge: [
    "Tómese su tiempo.",
    { pauseMs: OPTION_PAUSE },
    "Presione 1 para ver cómo funciona el agendamiento.",
    "Presione 2 para información de precios.",
    "Presione 3 para hablar con una persona.",
    "O presione 9 para dejar un mensaje.",
  ],
  closing: [
    "No hay problema, le dejo seguir.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para que esto conteste sus propias llamadas.",
    "¡Gracias por llamar, y que tenga un buen día!",
  ],
  voicemail: [
    "Gracias, recibí su mensaje.",
    "Le aclaro algo: esta es la línea de demostración, así que no se guardó nada. En su propia línea, ese mensaje llega a su panel y a su correo.",
    "Esto fue un ejemplo real de cómo sonará su propio negocio con ReceptionAI.",
    "Visite receptionai.store para que esto conteste sus propias llamadas.",
    "¡Adiós!",
  ],
};
// Business-line Spanish pricing (a real account, not the demo line).
const ES_PRICING_LINES: SpokenLine[] = [
  "Con gusto le ayudo con eso.",
  "Starter cuesta 99 dólares al mes, Growth 199, y Scale 399.",
  "Todos los planes son mes a mes, así que no hay contrato y puede cancelar cuando quiera.",
  "Visite receptionai.store para comparar los planes, o presione 3 para hablar con una persona.",
];

// One call-control POST. Never throws: a network error, an unparseable reply or a timeout is
// reported as ok=false so the caller can fall back instead of leaving the call waiting on audio
// that will never arrive. TTS commands (speak/gather carry a `voice`) get a timeout, which turns
// a hung request into a retryable failure; hangup/bridge/dial are left untimed on purpose.
//
// It returns the PROVIDER'S OWN error text, not just a boolean. The owner's real call on
// 2026-10-29 (wltelxMg) logged "TTS RETRY / TTS FALLBACK" with no reason attached — that is how
// the ElevenLabs voice stayed broken and invisible for a week. Every rejection is now logged at
// WARN level with the HTTP status and Telnyx's error body. The key itself is never logged: the
// Telnyx API key travels in the Authorization header, and `api_key_ref` is a reference (the
// identifier of an integration secret), not a secret value.
const TTS_CMD_TIMEOUT_MS = 12000;
// `http` separates "Telnyx answered and REFUSED this command" (a dead voice → step down the
// chain for good) from "the request never completed" (network blip / timeout → try the same
// voice again on the next prompt). Only an explicit refusal may retire a voice.
type SendResult = { ok: boolean; error: string; http?: boolean };
async function sendActionEx(cid: string, action: string, body: any): Promise<SendResult> {
  const timed = !!body?.voice;
  const label = `voice=${body?.voice || "-"}${body?.payload_type === "ssml" ? " ssml" : ""}`;
  try {
    const res = await fetch(`${TELNYX}/calls/${cid}/actions/${action}`, {
      method: "POST", headers: th(), body: JSON.stringify(body),
      ...(timed ? { signal: AbortSignal.timeout(TTS_CMD_TIMEOUT_MS) } : {}),
    });
    let d: any;
    try { d = await res.json(); } catch { d = res.ok ? {} : { errors: [{ detail: `HTTP ${res.status}` }] }; }
    if (d.errors) {
      const detail = JSON.stringify(d.errors).slice(0, 400);
      console.warn(`[TTS] ${action} rejected HTTP ${res.status} ${label} — ${detail}`);
      return { ok: false, error: detail, http: true };
    }
    return { ok: true, error: "" };
  } catch (e: any) {
    const detail = String(e?.message || e).slice(0, 200);
    console.warn(`[TTS] ${action} failed ${label} — ${detail}`);
    return { ok: false, error: detail, http: false };
  }
}
async function sendAction(cid: string, action: string, body: any): Promise<boolean> {
  return (await sendActionEx(cid, action, body)).ok;
}
// True when a call-control body asks Telnyx for an ElevenLabs voice (`ElevenLabs.Default.<id>`).
function isElevenLabsVoice(body: any): boolean {
  return typeof body?.voice === "string" && body.voice.startsWith("ElevenLabs.");
}
// The same command with the optional speech-rate setting removed (see cmd() below).
function withoutSpeed(body: any): any {
  const next: any = { ...body };
  if (next.voice_settings && typeof next.voice_settings === "object") {
    const settings = { ...next.voice_settings };
    delete settings.speed;
    next.voice_settings = settings;
  }
  return next;
}
// ── Slower, warmer delivery for the fallback voice ───────────────────────────
// The owner heard Polly.Joanna-Neural at its DEFAULT rate on 2026-10-29 and said the English
// side sounds "very fast and not friendly, in a rush". Polly has no rate knob in VoiceSettings
// (voice_speed is Telnyx-Ultra-only), so the honest lever is SSML: Telnyx `speak` takes
// payload_type "ssml" and Amazon Polly honours <prosody rate="..."> (confirmed in the Telnyx
// OpenAPI spec, SpeakRequest.payload_type enum ["text","ssml"]). Note SpeakRequest.service_level
// "basic" allows ONLY en-US + text, so SSML is never the only path: if a voice or account
// rejects it, cmd() retries the same words as plain text so a caller is never left in silence.
const POLLY_RATE = process.env.POLLY_RATE || "88%";
function ssmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function ssmlSlow(text: string): string {
  return `<speak><prosody rate="${POLLY_RATE}">${ssmlEscape(text)}</prosody></speak>`;
}
// The same command, spoken slowly by the default Polly neural voice for that language instead.
function pollyFallbackBody(body: any): any {
  const next: any = { ...body };
  delete next.voice_settings;
  next.voice = POLLY_VOICE.en.voice;
  next.language = POLLY_VOICE.en.language;
  if (next.payload_type !== "ssml") {
    next.payload_type = "ssml";
    next.payload = ssmlSlow(String(next.payload || ""));
  }
  return next;
}
// The same Polly command with the SSML stripped back to plain text (last resort: a voice or an
// account tier that refuses payload_type "ssml" must still make a sound).
function plainPollyBody(body: any): any {
  const next: any = { ...body };
  delete next.voice_settings;
  next.voice = POLLY_VOICE.en.voice;
  next.language = POLLY_VOICE.en.language;
  delete next.payload_type;
  next.payload = String(body?.payload || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  return next;
}
// ── English voice chain: warmth first, never silence ─────────────────────────
// Owner report #2 (2026-10-29): the English line "still sounds rushed and unfriendly" and he
// asked for a "sympathetic, harmonious" voice. Pacing alone could not fix that — the caller was
// hearing Amazon Polly's Joanna, documented as "informative, professional", which is exactly the
// businesslike tone he describes, because the ElevenLabs premium voice is refused by Telnyx on
// every real call and cmd() quietly fell back. So the VOICE ITSELF changes here.
//
// The chain is walked at runtime, warmest first: the first voice this account ACCEPTS is the one
// callers hear, and a voice Telnyx refuses is retired for the life of the process so no caller
// pays for the same rejection twice. Generative voices take plain text — they need no SSML rate
// control, the pauses come from real silence between separate speaks (TTS_PACING). Only the
// neural safety nets keep the slowed SSML wrapper, and if the account refuses SSML the same
// voice says the same words as plain text.
//
// On "Generative": Telnyx's published voice catalog (developers.telnyx.com/docs/tts-stt/
// tts-available-voices) lists standard and -Neural Polly voices only — there is no -Generative
// entry — while the OpenAPI schema shows generative voices as `aws.Polly.Generative.<VoiceId>`.
// Both spellings are probed below; if the account accepts neither, the chain lands on the warm
// conversational neural voices and finally on the known-good Joanna. Which one won is logged at
// call start (logVoiceForCall) and on every step-down, so "what did the caller hear?" is never
// a guess again.
type EnVoice = { voice: string; language: string; ssml: boolean; note: string };
const EN_VOICE_CHAIN: EnVoice[] = [
  { voice: "Polly.Danielle-Generative",    language: "en-US", ssml: false, note: "generative, warm conversational female" },
  { voice: "AWS.Polly.Generative.Danielle", language: "en-US", ssml: false, note: "generative, OpenAPI spelling" },
  { voice: "Polly.Joanna-Generative",      language: "en-US", ssml: false, note: "generative, warm US female" },
  { voice: "Polly.Ruth-Generative",        language: "en-US", ssml: false, note: "generative, friendly US female" },
  { voice: "Polly.Danielle-Neural",        language: "en-US", ssml: true,  note: "neural, conversational + slowed" },
  { voice: "Polly.Ruth-Neural",            language: "en-US", ssml: true,  note: "neural, friendly + slowed" },
  { voice: "Polly.Joanna-Neural",          language: "en-US", ssml: true,  note: "known-good safety net + slowed" },
  { voice: "Polly.Joanna",                 language: "en-US", ssml: false, note: "standard engine, last resort" },
];
// Pin one voice without a deploy (TTS_EN_VOICE=Polly.Danielle-Neural). The rest of the chain
// stays behind the pin, so a pinned voice this account refuses still cannot leave a caller silent.
const EN_VOICE_PIN = String(process.env.TTS_EN_VOICE || "").trim();
const EN_VOICES: EnVoice[] = EN_VOICE_PIN
  ? [{ voice: EN_VOICE_PIN, language: "en-US", ssml: /-Neural$/i.test(EN_VOICE_PIN), note: "pinned by TTS_EN_VOICE" },
     ...EN_VOICE_CHAIN.filter((c) => c.voice !== EN_VOICE_PIN)]
  : EN_VOICE_CHAIN;
// Voices this account explicitly refused. Process-wide and bounded; a voice that merely failed
// to answer (network blip) is NOT retired — SendResult.http tells the two apart.
const EN_VOICE_DEAD = new Set<string>();
function currentEnVoice(): EnVoice {
  for (const v of EN_VOICES) if (!EN_VOICE_DEAD.has(v.voice)) return v;
  return EN_VOICES[EN_VOICES.length - 1];
}
type ChainVoice = { voice: string; language: string; ssml: boolean; note: string };
function chainVoiceBody(text: string, v: ChainVoice): any {
  return v.ssml
    ? { payload_type: "ssml", payload: ssmlSlow(text), voice: v.voice, language: v.language }
    : { payload: text, voice: v.voice, language: v.language };
}
function enVoiceBody(text: string, v: EnVoice): any {
  return chainVoiceBody(text, v);
}

// ── Spanish voice chain: warmth first, never silence (2026-10-29) ────────────
// Spanish was the weak leg: one fixed voice, plain text, and TTS_PACING.es = 0, so every prompt
// was issued in one breath on an un-slowed voice. It now walks a chain exactly like English, so
// the caller hears the warmest voice this account ACCEPTS and a refusal can never leave them in
// silence. Candidates come from Telnyx's live voice catalogue
// (developers.telnyx.com/docs/tts-stt/tts-available-voices), NOT from guesswork:
//   · es-US female voices that exist: Lupe-Neural (neural), Lupe, Penelope (standard).
//   · es-MX female neural: Mia-Neural.  es-ES: Lucia-Neural (Castilian accent — not for US callers).
//   · There is NO "Penelope-Neural" and NO es-US Mia: Penelope is standard-engine only and Mia is
//     es-MX. Probing a voice the catalogue does not list would just buy a rejected command on the
//     first Spanish call of every process, so the chain only contains real voices.
// Warmest first: Mia-Neural is the conversational, unhurried es-MX female; Lupe-Neural (the fixed
// default this replaces) is the es-US safety net so a refused es-MX voice changes nothing for the
// caller but the accent; plain Penelope is the standard-engine last resort.
// TTS_ES_VOICE=<voice>[:<locale>] pins any voice without a deploy; the chain stays behind the pin.
const ES_VOICE_CHAIN: ChainVoice[] = [
  { voice: "Polly.Mia-Neural",  language: "es-MX", ssml: true,  note: "neural, warm conversational female (es-MX)" },
  { voice: "Polly.Lupe-Neural", language: "es-US", ssml: true,  note: "neural, US-Spanish female — the previous fixed default" },
  { voice: "Polly.Penelope",    language: "es-US", ssml: false, note: "standard engine, last resort" },
];
const ES_VOICE_PIN_RAW = String(process.env.TTS_ES_VOICE || "").trim();
const ES_VOICE_PIN: ChainVoice | null = (() => {
  if (!ES_VOICE_PIN_RAW) return null;
  const [voice, locale] = ES_VOICE_PIN_RAW.split(":");
  const known = ES_VOICE_CHAIN.find((c) => c.voice.toLowerCase() === voice.toLowerCase());
  return {
    voice,
    language: (locale || known?.language || "es-US").trim(),
    ssml: /-Neural$/i.test(voice),
    note: "pinned by TTS_ES_VOICE",
  };
})();
const ES_VOICES: ChainVoice[] = (() => {
  const pin = ES_VOICE_PIN;
  if (!pin) return ES_VOICE_CHAIN;
  return [pin, ...ES_VOICE_CHAIN.filter((c) => c.voice.toLowerCase() !== pin.voice.toLowerCase())];
})();
const ES_VOICE_DEAD = new Set<string>();
function currentEsVoice(): ChainVoice {
  for (const v of ES_VOICES) if (!ES_VOICE_DEAD.has(v.voice)) return v;
  return ES_VOICES[ES_VOICES.length - 1];
}
// Walk one language's chain: warmest first, and the first voice the account ACCEPTS is the one
// the caller hears. A voice Telnyx explicitly refuses is retired for the life of the process so
// no caller pays for the same rejection twice; a network failure is NOT retired (SendResult.http
// tells the two apart). SSML refused by the account tier falls back to the same voice and the
// same words as plain text, so a rate setting can never cost a caller the prompt.
async function walkVoiceChain(
  cid: string, action: string, text: string,
  chain: ChainVoice[], dead: Set<string>, extra: any, label: string
): Promise<boolean> {
  for (const v of chain) {
    if (dead.has(v.voice)) continue;
    let res = await sendActionEx(cid, action, { ...chainVoiceBody(text, v), ...extra });
    if (!res.ok && v.ssml) {
      // SSML refused by the account tier → same voice, same words, plain text.
      console.warn(`[TTS] SSML refused — retrying ${v.voice} as plain text (call ${String(cid).slice(-8)})`);
      res = await sendActionEx(cid, action, { ...chainVoiceBody(text, { ...v, ssml: false }), ...extra });
    }
    if (res.ok) return true;
    if (res.http) {
      dead.add(v.voice);
      if (dead.size > 50) dead.clear(); // bounded: never grow forever
      console.warn(`[TTS] VOICE REJECTED: ${v.voice} (${v.note}) — provider said: ${res.error}. Stepping down the ${label} voice chain.`);
    } else {
      console.warn(`[TTS] voice unreachable this time: ${v.voice} — ${res.error}. Trying the next voice, not retiring it.`);
    }
  }
  console.error(`[TTS] every ${label} voice was refused — this prompt has no audio (call ${String(cid).slice(-8)})`);
  return false;
}
// Every spoken command goes through here. The opt-in ElevenLabs path behaves exactly as before
// (cmd() owns its fallback); English and Spanish each walk their own voice chain.
async function voiceCmd(cid: string, action: string, text: string, lang: string, extra: any = {}): Promise<boolean> {
  if (endedCalls.has(cid)) {
    console.log(`[TTS] ${action} skipped — call ${String(cid).slice(-8)} has already ended`);
    return false;
  }
  const l = lang === "es" ? "es" : "en";
  if (l === "es") {
    return walkVoiceChain(cid, action, text, ES_VOICES, ES_VOICE_DEAD, extra, "Spanish");
  }
  if (ELEVENLABS_ENABLED && ELEVENLABS_API_KEY_REF) {
    return cmd(cid, action, { ...ttsVoiceParams(text, l), ...extra });
  }
  return walkVoiceChain(cid, action, text, EN_VOICES, EN_VOICE_DEAD, extra, "English");
}
// The one line to grep after a real call: exactly which English voice the caller is about to hear.
function logVoiceForCall(cid: string) {
  const v = currentEnVoice();
  const s = currentEsVoice();
  const premium = ELEVENLABS_ENABLED && ELEVENLABS_API_KEY_REF ? `, premium=ElevenLabs.Default.${ELEVENLABS_VOICE_ID}` : "";
  console.log(
    `[TTS] English voice = ${v.voice} (pacing=${TTS_PACING.en}ms${v.ssml ? `, ssml rate=${POLLY_RATE}` : ""}${premium}) ` +
    `· Spanish voice = ${s.voice} · call ${String(cid).slice(-8)}`
  );
  // Same shape as the English line: exactly which Spanish voice a caller who presses 2 will hear.
  console.log(
    `[TTS] Spanish voice = ${s.voice} (lang=${s.language}, pacing=${TTS_PACING.es}ms${s.ssml ? `, ssml rate=${POLLY_RATE}` : ""}) ` +
    `· call ${String(cid).slice(-8)}`
  );
}
// Calls where ElevenLabs already failed: skip the premium voice for the REST of that call
// instead of paying two dead round-trips (and the silent beat they cost) on every prompt.
const ELEVENLABS_DOWN = new Set<string>();
async function cmd(cid: string, action: string, body: any = {}) {
  // Never speak into, or listen on, a call that has already hung up (see markCallEnded).
  if ((action === "speak" || action === "gather" || action === "record_start") && endedCalls.has(cid)) {
    console.log(`[Telnyx] ${action} skipped — call ${String(cid).slice(-8)} has already ended`);
    return false;
  }
  const eleven = isElevenLabsVoice(body);
  // Known-bad voice for this call → go straight to the slowed Polly path.
  if (eleven && ELEVENLABS_DOWN.has(cid)) {
    return (await sendActionEx(cid, action, pollyFallbackBody(body))).ok;
  }
  const first = await sendActionEx(cid, action, body);
  if (first.ok) return true;
  // ── ElevenLabs safety fallback (centralised here so it covers EVERY voice command: speak,
  // gather, speakWithQueueControl, promptAndWait and any future one) ───────────────────────
  // The premium voice must never cost a caller the prompt: when Telnyx refuses an ElevenLabs
  // command (bad/expired api_key_ref, freemium account, ElevenLabs-side error, timeout), the
  // SAME command is retried once with the equivalent Polly voice. It is one logical command, so
  // callers keep counting one segment (speakOnly's speakSegments reconciliation stays exact).
  if (eleven) {
    // Step 1: retry the SAME ElevenLabs command without the optional `speed` setting. Speech
    // rate is a nicety; the premium voice is the product. If a live API ever rejects that field,
    // the caller should still hear Rachel at her default rate rather than drop to Polly.
    if (body?.voice_settings && "speed" in body.voice_settings) {
      console.warn(
        `[TTS] RETRY without speed: ${action} ${body.voice} (call ${String(cid).slice(-8)}) — ` +
        `first attempt said: ${first.error}`
      );
      if ((await sendActionEx(cid, action, withoutSpeed(body))).ok) return true;
    }
    // Step 2: provider-level failure (bad/expired integration secret, ElevenLabs plan/outage).
    // This is a WARNING, not a debug line: a silent downgrade is what hid this for a week. The
    // call keeps working in the slowed Polly voice, and every prompt for the rest of this call
    // skips ElevenLabs entirely.
    ELEVENLABS_DOWN.add(cid);
    if (ELEVENLABS_DOWN.size > 500) ELEVENLABS_DOWN.clear(); // bounded: never grow forever
    console.warn(
      `[TTS] FALLBACK: ${body.voice} is unavailable — call ${String(cid).slice(-8)} continues in ` +
      `${pollyFallbackBody(body).voice} at ${POLLY_RATE} rate. Provider error: ${first.error}`
    );
    const polly = pollyFallbackBody(body);
    if ((await sendActionEx(cid, action, polly)).ok) return true;
    // Step 3: SSML refused (service_level "basic" allows only en-US + text). Same words, plain
    // text, still preceded by the pacing gaps — slower than before but never silence.
    console.warn(`[TTS] SSML refused — retrying ${polly.voice} as plain text (call ${String(cid).slice(-8)})`);
    return (await sendActionEx(cid, action, plainPollyBody(body))).ok;
  }
  // Non-ElevenLabs SSML (the normal slowed Polly path) refused → same words as plain text.
  if (body?.payload_type === "ssml") {
    console.warn(`[TTS] SSML refused — retrying ${body.voice} as plain text (call ${String(cid).slice(-8)})`);
    return (await sendActionEx(cid, action, plainPollyBody(body))).ok;
  }
  return false;
}
// ── TTS voice selection ──────────────────────────────────────────────────────
//   Spanish — the Spanish voice chain above (warmest first: Mia-Neural → Lupe-Neural → Penelope),
//             slowed SSML with a plain-text retry, paced at TTS_PACING.es.
//   English — the voice chain above (warmest first, one voice for the whole call).
//   ElevenLabs (BYOK) — opt-in only, English only; see ELEVENLABS_ENABLED.
// Additive — previous fixes (WebSocket port, greeting, iOS CSS) are untouched.
const ELEVENLABS_API_KEY_REF = process.env.ELEVENLABS_API_KEY_REF || "";
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || "21m00Tcm4TlvDq8ikWAM"; // ElevenLabs "Rachel" (English)
// Rate of speech for the English premium voice. ElevenLabs' default (1.0) reads the script
// faster than a person would; 0.9 is unhurried without sounding sedated. Env-tunable, clamped
// to ElevenLabs' documented range in ttsVoiceParams().
const ELEVENLABS_SPEED = Number(process.env.ELEVENLABS_SPEED || "0.9");
// ElevenLabs is now OPT-IN (2026-10-29). Telnyx refuses our ElevenLabs voice on every real
// call, so it was costing each caller two dead round-trips and a silent beat before the Polly
// fallback — and the caller heard Polly anyway. Set TTS_ENABLE_ELEVENLABS=1 to keep diagnosing
// the integration; until then the English voice comes from EN_VOICE_CHAIN.
const ELEVENLABS_ENABLED = /^(1|true|yes)$/i.test(String(process.env.TTS_ENABLE_ELEVENLABS || ""));
const POLLY_VOICE: Record<"en" | "es", { voice: string; language: string }> = {
  en: { voice: "Polly.Joanna-Neural", language: "en-US" },
  // Historical Spanish default, kept as the documented es-US fallback voice. Spanish prompts no
  // longer read this: they walk ES_VOICE_CHAIN (currentEsVoice), warmest first.
  es: { voice: "Polly.Lupe-Neural", language: "es-US" },
};
function ttsVoiceParams(text: string, lang: string): any {
  const l = lang === "es" ? "es" : "en";
  // Spanish: whichever voice in the Spanish chain this account accepts (warmest first).
  if (l === "es") {
    return chainVoiceBody(text, currentEsVoice());
  }
  // English premium tier — opt-in only. Kept intact so the integration can still be diagnosed by
  // flipping one env var; it is off the default path because Telnyx refuses it on real calls and
  // the caller heard Polly anyway.
  if (ELEVENLABS_ENABLED && ELEVENLABS_API_KEY_REF) {
    const settings: any = { api_key_ref: ELEVENLABS_API_KEY_REF };
    // `speed` is the documented ElevenLabs-only field of Telnyx VoiceSettings (distinct from
    // `voice_speed`, which applies to Telnyx Ultra voices only), kept inside ElevenLabs' 0.7–1.2
    // window. cmd() retries without it if the live API refuses it, so a tuning value can never
    // cost a caller the premium voice.
    if (Number.isFinite(ELEVENLABS_SPEED) && ELEVENLABS_SPEED >= 0.7 && ELEVENLABS_SPEED <= 1.2) {
      settings.speed = ELEVENLABS_SPEED;
    }
    return {
      payload: text,
      voice: `ElevenLabs.Default.${ELEVENLABS_VOICE_ID}`,
      voice_settings: settings,
    };
  }
  // English: whichever voice in the chain this account accepts (warmest first).
  return enVoiceBody(text, currentEnVoice());
}

async function promptAndWait(cid: string, text: string) {
  return voiceCmd(cid, "gather", text, "en", {
    type: "dtmf",
    minimum_digits: 1,
    maximum_digits: 1,
    timeout_millis: 8000,
  });
}

// NOTE: `lang` is intentionally required — omitting it silently sent Spanish text to the English
// voice (the original bilingual-prompt bug). Callers must pass the language of the text.
// How many speak commands we queued and have not yet seen `call.speak.ended` for.
const speakSegments = new Map<string, number>();
async function speakOnly(cid: string, text: string, lang: string, extra: any = {}) {
  speakSegments.set(cid, (speakSegments.get(cid) || 0) + 1);
  const ok = await voiceCmd(cid, "speak", text, lang, extra);
  if (!ok) {
    // Never leave the counter stuck if Telnyx rejected the command — otherwise the call
    // would wait forever for an event that will not arrive.
    const left = Math.max(0, (speakSegments.get(cid) || 1) - 1);
    if (left === 0) speakSegments.delete(cid); else speakSegments.set(cid, left);
  }
  return ok;
}

// Optional stop/queue control for one speak (Telnyx SpeakRequest.stop):
// "current" stops the audio playing now, "all" also clears the rest of the queue.
async function speakWithQueueControl(cid: string, text: string, lang: string, stop: "current" | "all") {
  return voiceCmd(cid, "speak", text, lang, { stop });
}

// ── Natural pacing (owner report 2026-10-29: "the English voice is way too fast") ──────────
// Root cause: the segments of one prompt were ISSUED back to back with nothing but an HTTP
// round-trip between them, so ElevenLabs "Rachel" read "Thanks for calling ReceptionAI! You've
// reached a live demo ... press 1 ... press 2 ... So, how can I help you today?" as one rushed
// breath with no beat between the ideas. Telnyx neural voices take plain text (no SSML for
// them), so the only honest pause lever is REAL SILENCE between queued speaks: hold the next
// `speak` for a moment and the caller hears a human beat. (This block was English-only at first;
// Spanish was still issued in one breath. Since 2026-10-29 both languages are paced.)
// Bounded on purpose: nothing is ever added AFTER the last utterance, so the DTMF gather still
// arms the instant the audio ends (#34/#35 single-gather rule intact).
// 2026-10-29 (second owner report — "still very fast and not friendly"): 220 ms was not enough
// once the voice itself was slowed, so English now gets 320 ms between ideas and one longer beat
// (OPTION_PAUSE) before the option list. Spanish was 0 until 2026-10-29 — see below.
// Spanish now gets the same treatment as English (2026-10-29). 300 ms — not the English 320 —
// because Spanish is spoken faster per syllable and a Spanish speaker's natural inter-sentence
// beat is slightly shorter; the point is that the caller hears a beat at all instead of one
// 40-word breath. The longer beat before an option list is OPTION_PAUSE, shared by both languages.
// Nothing is ever added AFTER the last utterance (the single gather is armed by the last
// `call.speak.ended`), so keypresses are still never dropped.
const TTS_PACING: Record<"en" | "es", number> = { en: 320, es: 300 };
// A prompt is a list of things to say, in order. `{ pauseMs }` is a silent beat with no audio —
// the only honest way to get one, since a neural voice reads a comma as a breath, not a pause.
type SpokenLine = string | { pauseMs: number };
// A real gap between two queued speaks, per language (en 320 ms, es 300 ms).
async function paceGap(lang: string) {
  const ms = TTS_PACING[lang === "es" ? "es" : "en"];
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}
// Split ONE payload at sentence boundaries so a two-sentence line gets its own beat. Only splits
// where a sentence ends and the next one starts with a capital (so "$99 a month" and
// "receptionai.store" are never cut). Spanish text is always returned as a single segment.
function splitForPacing(text: string, lang: string): string[] {
  if (!text) return [];
  // Spanish used to be returned whole, so a two-sentence Spanish line was one utterance. It now
  // splits like English, but a Spanish sentence can also START with ¿ or ¡ (and its capitals are
  // accented), so those count as a boundary too. "$99.50" / "receptionai.store" / "9:00 a. m."
  // never split: a boundary needs a space AND a following capital or opening mark.
  const parts = (lang === "es"
    ? text.split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÜÑ¿¡"'])/)
    : text.split(/(?<=[.!?])\s+(?=[A-Z"'])/)
  ).map((s) => s.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [text];
}
// Speak several short lines as separate utterances. This is how this pipeline gets natural
// pauses: Telnyx drives its neural voices with plain text (`payload_type: "text"`, SSML is not
// supported for them), so one long comma-spliced sentence ("press 1 to ..., press 2 to ...")
// comes out as a single flat breath. Separate speaks queue in order and each one gets its own
// sentence-final intonation — the same mechanism the owner ear-confirmed in #26 — and the gap
// above gives each idea room to land instead of running them together.
// Returns how many utterances Telnyx ACCEPTED — 0 means the prompt never played at all
// (every speak was refused), which a caller-reachable path must not treat as "spoken".
async function speakLines(cid: string, lines: SpokenLine[], lang: string, opts: { flushFirst?: boolean } = {}): Promise<number> {
  let spoken = 0;
  for (const raw of lines) {
    if (!raw) continue;
    if (typeof raw === "object") { await new Promise((r) => setTimeout(r, raw.pauseMs)); continue; }
    for (const line of splitForPacing(raw, lang)) {
      if (!line) continue;
      if (spoken > 0) await paceGap(lang);
      // flushFirst: this is the answer to a keypress, so drop whatever is still queued behind it
      // (Telnyx SpeakRequest.stop "all"). The caller hears the answer the moment they press
      // instead of after the rest of the menu.
      const extra = spoken === 0 && opts.flushFirst ? { stop: "all" } : {};
      if (await speakOnly(cid, line, lang, extra)) spoken++;
    }
  }
  return spoken;
}
// One payload, paced internally (sentence-ending beats) — used for single-line prompts that
// carry more than one idea, e.g. the demo silence nudge.
async function speakPaced(cid: string, text: string, lang: string) {
  return speakLines(cid, [text], lang);
}
// The Spanish menu opener. The FIRST segment is issued on its own with stop:"all" so the English
// prompt still queued behind the language question is dropped when the caller pressed 2 early —
// exactly what the English demo opener does for the Spanish leg — then one real beat, then every
// option as its own utterance. Nothing is issued after the last one, so the single DTMF gather
// still arms the instant the audio ends.
async function speakSpanishGreeting(cid: string, lines: SpokenLine[]) {
  const [first, ...rest] = lines;
  if (typeof first === "string" && first) {
    await speakWithQueueControl(cid, first, "es", "all");
    await paceGap("es");
  } else if (first) {
    await speakLines(cid, [first], "es");
  }
  if (rest.length) await speakLines(cid, rest, "es");
}

// ── Telnyx outbound dial ──────────────────────────────────────────────────
async function dialOutbound(toNumber: string, fromNumber: string, webhookUrl: string): Promise<string | null> {
  if (!TELNYX_CONNECTION_ID) {
    console.error("TELNYX_CONNECTION_ID not set — cannot dial outbound");
    return null;
  }
  const res = await fetch(`${TELNYX}/calls`, {
    method: "POST", headers: th(),
    body: JSON.stringify({
      connection_id: TELNYX_CONNECTION_ID,
      to: toNumber,
      from: fromNumber,
      webhook_url: webhookUrl,
    }),
  });
  const d = await res.json() as any;
  if (d.errors) { console.error("dialOutbound ERR:", JSON.stringify(d.errors).slice(0, 200)); return null; }
  return d.data?.call_control_id || null;
}

// ── Telnyx number lookup ──────────────────────────────────────────────────
async function lookupNumber(phoneNumber: string) {
  const res = await fetch(`${TELNYX}/phone_numbers/${phoneNumber}`, { headers: th() });
  const d = await res.json() as any;
  return d.data || null;
}

// ── Appointment lookup by phone ────────────────────────────────────────────
async function lookupAppointmentsByPhone(phoneNumber: string, orgId: string): Promise<any[]> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return [];
  try {
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT a.id, a.title, a.start_time, a.status, a.service_type,
             c.first_name, c.last_name, c.phone
      FROM appointments a
      JOIN contacts c ON c.id = a.contact_id
      WHERE c.phone = ${phoneNumber}
        AND a.organization_id = ${orgId}
        AND a.status IN ('confirmed', 'scheduled')
        AND a.start_time >= NOW()
      ORDER BY a.start_time ASC
      LIMIT 5
    `;
    return rows;
  } catch (err) {
    console.error("[DB] appointment lookup failed:", String(err).slice(0, 100));
    return [];
  }
}

// ── Reschedule appointment in DB ──────────────────────────────────────────
async function rescheduleAppointment(apptId: string, newDate: string, newTime: string): Promise<boolean> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return false;
  try {
    const sql = neon(dbUrl);
    const newStart = `${newDate}T${newTime}:00`;
    const duration = await sql`SELECT EXTRACT(EPOCH FROM (end_time - start_time))/60 as mins FROM appointments WHERE id = ${apptId}`;
    const mins = Number(duration[0]?.mins || 60);
    const endDate = new Date(new Date(newStart).getTime() + mins * 60000);
    const endTime = endDate.toISOString().split("T")[1].substring(0, 5);
    const newEnd = `${newDate}T${endTime}:00`;
    await sql`UPDATE appointments SET start_time = ${newStart}::timestamp, end_time = ${newEnd}::timestamp, status = 'rescheduled', updated_at = NOW() WHERE id = ${apptId}`;
    syncAppointmentToGoogle(apptId).catch(() => {});
    console.log(`[DB] Rescheduled appointment ${apptId.slice(0, 8)} to ${newDate} ${newTime}`);
    return true;
  } catch (err) {
    console.error("[DB] reschedule failed:", String(err).slice(0, 100));
    return false;
  }
}

// ── Waitlist helpers ────────────────────────────────────────────────────────
async function addToWaitlist(phone: string, orgId: string, date: string, name: string): Promise<boolean> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return false;
  try {
    const sql = neon(dbUrl);
    // Insert or update contact with waitlist tag
    const existing = await sql`SELECT id FROM contacts WHERE phone = ${phone} AND organization_id = ${orgId} LIMIT 1`;
    if (existing[0]) {
      await sql`UPDATE contacts SET tags = COALESCE(tags, '[]'::jsonb) || '["waitlist"]'::jsonb, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('waitlist_date', ${date}, 'waitlist_name', ${name}), updated_at = NOW() WHERE id = ${existing[0].id}`;
    } else {
      await sql`INSERT INTO contacts (id, organization_id, phone, first_name, tags, metadata) VALUES (gen_random_uuid(), ${orgId}, ${phone}, ${name}, '["waitlist"]'::jsonb, jsonb_build_object('waitlist_date', ${date}, 'waitlist_name', ${name}))`;
    }
    return true;
  } catch (err) {
    console.error("[DB] waitlist add failed:", String(err).slice(0, 100));
    return false;
  }
}

async function notifyFirstWaitlistEntry(orgId: string, date: string, fromNumber: string): Promise<boolean> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return false;
  try {
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT id, phone, first_name, metadata->>'waitlist_date' as wdate
      FROM contacts
      WHERE organization_id = ${orgId}
        AND tags ? 'waitlist'
        AND metadata->>'waitlist_date' = ${date}
      ORDER BY created_at ASC LIMIT 1
    `;
    if (!rows[0]) return false;
    const entry = rows[0];
    await sendSms(smsSenderForOrg(fromNumber), entry.phone,
      `A slot just opened on ${date}! Reply YES to claim it, or visit receptionai.store to book.`, "followup");
    await sql`UPDATE contacts SET tags = tags - 'waitlist', updated_at = NOW() WHERE id = ${entry.id}`;
    console.log(`[Waitlist] Notified ${entry.phone} about slot on ${date}`);
    return true;
  } catch (err) {
    console.error("[DB] waitlist notify failed:", String(err).slice(0, 100));
    return false;
  }
}

// ── Conversation lifecycle: create at ANSWER, not at hangup ──────────────────
// The conversation row used to be INSERTed at hangup only. A voicemail recording arrives
// MID-call, so there was no parent row yet: the recordings INSERT violated its
// conversation_id FK, the error was swallowed, and the audio was lost while the owner still
// got the alert SMS (dashboard honestly said "Not available"). Now the row exists from the
// moment the call is answered (status 'active'), mid-call writes can reference it, and the
// hangup path UPDATEs the same row instead of inserting a second one (one call = one row).
// Demo line (727) 966-7556 is public and must never create rows: orgId is null there, so this
// returns immediately and the demo path is untouched.
async function ensureCallConversation(cs: CallState): Promise<void> {
  if (cs.conversationId) return;
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl || !cs.orgId) return;
  try {
    const sql = neon(dbUrl);
    // Resolve the dialed line so per-line analytics work (best effort — never blocks the row)
    let phoneNumberId: string | null = null;
    try {
      const pnRows = await sql`
        SELECT id FROM phone_numbers
        WHERE phone_number = ${cs.toNumber}
          AND is_active = true
        LIMIT 1
      `;
      phoneNumberId = (pnRows[0]?.id as string) || null;
    } catch (err) {
      console.warn("[DB] phone number lookup failed (analytics only):", String(err).slice(0, 100));
    }
    const conversationId = crypto.randomUUID();
    await sql`
      INSERT INTO conversations
        (id, organization_id, contact_id, phone_number_id, type, status, direction,
         twilio_call_sid, started_at, is_demo)
      VALUES
        (${conversationId}, ${cs.orgId}, ${cs.callerContactId || null}, ${phoneNumberId},
         'call', 'active'::conversation_status, 'inbound', ${cs.callControlId || null},
         ${cs.startTime.toISOString()}, ${cs.isDemo === true})
    `;
    cs.conversationId = conversationId;
    console.log(`[DB] Conversation created at answer: ${conversationId.slice(0, 8)} (${cs.callerNumber})`);
  } catch (err) {
    // Never fatal: the hangup path falls back to its own INSERT so the call is still recorded.
    console.error("[DB] create conversation at answer failed:", String(err).slice(0, 140));
  }
}
// ── Recording playback links ────────────────────────────────────────────────
// An <audio> element cannot send an Authorization header, so the dashboard plays a recording
// through a link that carries its own short-lived signature: HMAC-SHA256 over id+expiry keyed
// with JWT_SECRET. A link is only ever minted for rows in the caller's own org, so it cannot
// be replayed against someone else's recording.
const RECORDING_LINK_TTL_SECONDS = 6 * 60 * 60;
function recordingAudioPath(recordingId: string): string {
  const exp = Math.floor(Date.now() / 1000) + RECORDING_LINK_TTL_SECONDS;
  const sig = createHmac("sha256", process.env.JWT_SECRET || "")
    .update(`${recordingId}.${exp}`)
    .digest("hex");
  return `/api/recordings/audio?id=${encodeURIComponent(recordingId)}&exp=${exp}&sig=${sig}`;
}
function verifyRecordingAudioSig(recordingId: string, exp: number, sig: string): boolean {
  const expected = createHmac("sha256", process.env.JWT_SECRET || "")
    .update(`${recordingId}.${exp}`)
    .digest("hex");
  const a = Buffer.from(sig, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}
// ── Voicemail helpers ────────────────────────────────────────────────────────
// `record_start` used to carry `timeout_secs: 60`. That field is the SILENCE timeout and it runs
// on call transcription, so Telnyx refused the command on every call that is being transcribed
// (error 90053, "Call recording can not be started with 'timeout_secs' while the call is being
// transcribed"): no beep, no audio, ever — the caller heard "leave your message after the tone"
// and then nothing. The hard 60 s cap we actually wanted is `max_length` (seconds, documented in
// the Telnyx RecordStartRequest), so Telnyx enforces it itself; the local timer below is only a
// backstop for the case where Telnyx never stops it.
const VOICEMAIL_MAX_SECONDS = 60;
const voicemailRecording = new Set<string>(); // cid → a recording is really running
const voicemailRecordTimers = new Map<string, ReturnType<typeof setTimeout>>();

function forgetVoicemailRecording(cid: string): void {
  const t = voicemailRecordTimers.get(cid);
  if (t) { clearTimeout(t); voicemailRecordTimers.delete(cid); }
  voicemailRecording.delete(cid);
}

// The prompt a caller hears before the beep — and WHEN the beep may fire (owner report 2026-11-21,
// call `2zCNrV8A`). He pressed 9 mid-menu, heard a beep buried in the menu, never heard the
// instruction, and hung up. Two causes, both fixed here and in the `call.speak.ended` handler:
//  1. the menu was never stopped, so its remaining sentences played over and past the prompt;
//  2. `record_start` was armed 800 ms after `speak` was ACCEPTED, not after the audio ENDED, so
//     the beep landed in the middle of the prompt and our own instruction was recorded.
// Now: flush everything queued (stop:"all"), speak the prompt exactly once, and start the
// recording only on the prompt's own `call.speak.ended` — with a fallback so a caller is never
// left waiting in silence if that event never arrives.
const VOICEMAIL_PROMPT_FALLBACK_MS = 6000;
// A `call.speak.ended` for menu audio we just flushed can land right after the flush; the prompt
// itself takes seconds, so an end inside the first half second is not our prompt.
const VOICEMAIL_PROMPT_MIN_MS = 500;
const pendingVoicemailPrompts = new Map<string, { timer: ReturnType<typeof setTimeout>; armedAt: number }>();

async function startVoicemailRecording(cid: string, lang: string): Promise<void> {
  if (endedCalls.has(cid)) return;
  const es = lang === "es";
  // Everything queued behind this press is about to be dropped by stop:"all", so none of those
  // segments will ever report `call.speak.ended`; reset the counter to this one prompt so the
  // prompt's own end is the one that counts.
  speakSegments.delete(cid);
  const spoken = await speakOnly(cid, es
    ? "Por favor deje su mensaje después del tono."
    : "Go ahead and leave your message after the tone, and I'll pass it along to the team.", lang, { stop: "all" });
  if (endedCalls.has(cid)) return;
  const prev = pendingVoicemailPrompts.get(cid);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    pendingVoicemailPrompts.delete(cid);
    if (endedCalls.has(cid)) return;
    console.warn(`[Voicemail] no call.speak.ended for the prompt on call ${String(cid).slice(-8)} after ${VOICEMAIL_PROMPT_FALLBACK_MS} ms — starting the recording anyway`);
    void beginVoicemailRecording(cid);
  }, VOICEMAIL_PROMPT_FALLBACK_MS);
  pendingVoicemailPrompts.set(cid, { timer, armedAt: Date.now() });
  if (!spoken) {
    // Telnyx refused the prompt: no `call.speak.ended` will ever arrive, so do not wait for one.
    clearTimeout(timer);
    pendingVoicemailPrompts.delete(cid);
    await beginVoicemailRecording(cid);
  }
}

async function beginVoicemailRecording(cid: string): Promise<void> {
  if (voicemailRecording.has(cid) || endedCalls.has(cid)) return;
  const res = await sendActionEx(cid, "record_start", {
    format: "mp3",
    channels: "single",
    play_beep: true,
    max_length: VOICEMAIL_MAX_SECONDS,
  });
  if (!res.ok) {
    // The caller is standing in silence: say so loudly, with Telnyx's own words.
    console.error(`[Voicemail] record_start REFUSED on call ${String(cid).slice(-8)} — no beep, no audio. Telnyx said: ${res.error}`);
    return;
  }
  voicemailRecording.add(cid);
  const t = setTimeout(() => {
    voicemailRecordTimers.delete(cid);
    if (!voicemailRecording.has(cid)) return;
    voicemailRecording.delete(cid);
    console.log(`[Voicemail] ${VOICEMAIL_MAX_SECONDS}s backstop reached — stopping the recording on call ${String(cid).slice(-8)}`);
    cmd(cid, "record_stop", {}).catch(() => {});
  }, VOICEMAIL_MAX_SECONDS * 1000);
  voicemailRecordTimers.set(cid, t);
  console.log(`[Voicemail] recording started on call ${String(cid).slice(-8)} (max ${VOICEMAIL_MAX_SECONDS}s, beep on)`);
}

/**
 * Persist a voicemail recording against the conversation created at answer.
 * Returns true only when a row was actually written, so the caller can tell whether the owner
 * alert may point at audio that exists.
 *
 * What is stored, honestly:
 *  - twilio_recording_sid: the Telnyx recording id — the DURABLE handle. Webhook recording
 *    URLs expire; /api/recordings/audio exchanges this id for a fresh URL on every play.
 *  - recording_url: the URL Telnyx delivered, kept as a fallback (may expire).
 *  - duration_seconds: only when Telnyx actually reported one, otherwise NULL and the UI says
 *    "Duration not recorded".
 * No transcript is written: transcription is not built, and inventing text would be a lie.
 */
async function saveVoicemailRecording(
  cs: CallState,
  recordingUrl: string,
  durationSeconds: number | null,
  recordingId: string | null
): Promise<boolean> {
  try {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl || !cs.orgId) return false;
    const sql = neon(dbUrl);
    // The row was created at answer — wait for that insert if it is still in flight.
    await cs.convReady?.catch(() => {});
    let conversationId = cs.conversationId || null;
    if (!conversationId) {
      const conv = await sql`
        SELECT id FROM conversations
        WHERE organization_id = ${cs.orgId} AND twilio_call_sid = ${cs.callControlId || null}
        ORDER BY created_at DESC LIMIT 1
      `;
      conversationId = (conv[0]?.id as string) || null;
    }
    if (!conversationId) {
      // Without a parent row the FK rejects the insert — say so instead of losing audio silently.
      console.error(`[Voicemail] no conversation row for ${cs.callerNumber} — recording NOT stored`);
      return false;
    }
    await sql`
      INSERT INTO recordings
        (id, organization_id, conversation_id, recording_url, duration_seconds,
         storage_provider, twilio_recording_sid, created_at)
      VALUES
        (gen_random_uuid(), ${cs.orgId}, ${conversationId}, ${recordingUrl || null},
         ${durationSeconds}, 'telnyx', ${recordingId}, NOW())
    `;
    cs.recordingStored = true;
    console.log(
      `[Voicemail] Stored recording ${recordingId || "(no id)"} on conv ${conversationId.slice(0, 8)} ` +
      `(${durationSeconds === null ? "duration not reported" : durationSeconds + "s"})`
    );
    return true;
  } catch (err) {
    console.error("[Voicemail] save recording failed:", String(err).slice(0, 160));
    return false;
  }
}

// ── The demo line must not keep the caller's voice ───────────────────────────
// `record_start` is what makes the beep, so Telnyx records the message even on the demo line,
// and the audio lands on our carrier account. No row is written here and the caller is told
// "nothing was saved" — deleting the carrier's copy is what makes that sentence true rather
// than merely reassuring. Fire-and-forget: a failed delete must never disturb the call.
async function deleteTelnyxRecording(recordingId: string): Promise<void> {
  try {
    const res = await fetch(`${TELNYX}/recordings/${encodeURIComponent(recordingId)}`, {
      method: "DELETE",
      headers: th(),
    });
    if (res.ok || res.status === 404) {
      console.log(`[Voicemail] demo-line recording ${recordingId} deleted from Telnyx — the caller was told nothing was saved`);
    } else {
      const body = await res.text().catch(() => "");
      console.warn(`[Voicemail] could not delete demo-line recording ${recordingId} (HTTP ${res.status}): ${body.slice(0, 120)}`);
    }
  } catch (err) {
    console.warn(`[Voicemail] could not delete demo-line recording ${recordingId}:`, String(err).slice(0, 120));
  }
}

async function notifyOwnerOfVoicemail(orgId: string, callerNumber: string, fromNumber: string, lang: string, recordingUrl?: string): Promise<void> {
  const es = lang === "es";
  // Email is unconditional (the owner always learns a message was left); the text only goes
  // out when this business opted into texting. A rejected text falls back to the email.
  const emailBody = [
    es
      ? `Tiene un nuevo mensaje de voz de ${callerNumber}.`
      : `You have a new voicemail from ${callerNumber}.`,
    "",
    es
      ? `Escúchelo aquí: ${DASHBOARD_NOTIFY_URL}/recordings`
      : `Listen here: ${DASHBOARD_NOTIFY_URL}/recordings`,
  ].join("\n");
  await deliverOwnerNotification({
    orgId,
    smsFrom: fromNumber,
    smsText: es
      ? `📞 Nuevo mensaje de voz de ${callerNumber}. Escúchelo en su panel: receptionai.store/dashboard/recordings`
      : `📞 New voicemail from ${callerNumber}. Listen on your dashboard: receptionai.store/dashboard/recordings`,
    smsKind: "owner_alert",
    emailSubject: es ? `Nuevo mensaje de voz de ${callerNumber}` : `New voicemail from ${callerNumber}`,
    emailBody,
    emailKind: "voicemail",
  });
}

// ── After-hours check ──────────────────────────────────────────────────────
async function isBusinessClosed(orgId: string): Promise<{ closed: boolean }> {
  if (!orgId) return { closed: false };
  try {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) return { closed: false };
    const sql = neon(dbUrl);
    const now = new Date();
    const dayOfWeek = String(now.getDay());
    const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const rows = await sql`
      SELECT is_closed, open_time, close_time FROM business_hours
      WHERE organization_id = ${orgId} AND day_of_week = ${dayOfWeek} LIMIT 1
    `;
    if (!rows[0] || rows[0].is_closed) return { closed: true };
    const { open_time, close_time } = rows[0];
    if (!open_time || !close_time) return { closed: false };
    if (timeStr < open_time || timeStr >= close_time) return { closed: true };
    return { closed: false };
  } catch { return { closed: false }; }
}

// ── AI call transcript generator ─────────────────────────────────────────────
async function generateCallTranscript(cs: CallState): Promise<string> {
  const lang = cs.language || "en";
  const dtmfStr = cs.dtmfHistory.length > 0 ? cs.dtmfHistory.join(",") : "none";
  const duration = Math.round((Date.now() - cs.startTime.getTime()) / 1000);
  const name = cs.callerFirstName || cs.callerNumber || "Unknown";
  const prompt = lang === "es"
    ? `Resume esta llamada en UNA frase breve: Llamada de ${name}, presiono ${dtmfStr}, duro ${duration}s.`
    : `Summarize this call in ONE brief sentence: Call from ${name}, pressed ${dtmfStr}, lasted ${duration}s.`;

  try {
    const apiKey = process.env.GEMINI_API_KEY || "";
    if (!apiKey) return "";
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${apiKey}`,
      { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 80, temperature: 0.5 },
        }) },
    );
    const data = await res.json() as any;
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  } catch { return ""; }
}

// ── Notification delivery: email first, SMS on opt-in ────────────────────────
// Owner direction 2026-11-03: "let's do the email for now, and if the customer wants the
// text, that could be an upgrade." Carriers block every text we send (Telnyx error 40010 —
// the sending number is not 10DLC-registered; 0 of 39 messages have ever been delivered), so
// email is the only channel that actually reaches a business owner today.
//
// Rules this block enforces:
//   • every owner notification goes out by email, unconditionally;
//   • a text is attempted ONLY for a business that opted in (organizations.sms_enabled,
//     migration 0009, DEFAULT false) — no money is spent on a message that cannot arrive;
//   • when a text IS attempted and fails, the email is the fallback, so the owner still
//     learns that a call happened. Nothing here may throw into a call flow.
const DASHBOARD_NOTIFY_URL = "https://www.receptionai.store/dashboard";

// ── email_deliveries: one row per outbound email ─────────────────────────────
// The implementation lives in src/lib/email-delivery.ts so the Stripe webhook route records the
// welcome email through the SAME path instead of a copy of it. These three wrappers keep every
// existing call site in this file unchanged.
function emailDeliveryDb(): any {
  const dbUrl = process.env.DATABASE_URL || "";
  return dbUrl ? neon(dbUrl) : null;
}

async function ensureEmailDeliveriesTable(sql: any): Promise<boolean> {
  const { ensureEmailDeliveriesTable: ensure } = await import("./src/lib/email-delivery");
  return ensure(sql);
}

// False when there was no DB or the insert failed — the caller logs that, because a missing
// row means the channel that is now the only one has no trail behind it.
async function recordEmailDelivery(row: {
  toEmail: string;
  subject: string;
  kind: string;
  orgId: string | null;
  status: "sent" | "failed";
  error: string | null;
}): Promise<boolean> {
  const { recordEmailDelivery: record } = await import("./src/lib/email-delivery");
  return record(row);
}

// The single place an email actually leaves the process. Returns true only when the provider
// accepted it — sendEmail() itself returns false (never throws) for a rejection or a missing
// RESEND_API_KEY, so a caller can never report a send that did not happen.
async function deliverEmail(
  toEmail: string,
  subject: string,
  body: string,
  kind: string,
  orgId: string | null,
  replyTo?: string,
): Promise<boolean> {
  const { deliverEmail: deliver } = await import("./src/lib/email-delivery");
  return deliver(toEmail, subject, body, kind, orgId, replyTo);
}

// Last 24h of email for /api/health. Never throws: a broken read reports zeros, because the
// health endpoint must always answer — and email is now the only notification channel.
async function emailDeliverySnapshot(): Promise<{
  provider: string;
  sent24h: number;
  failed24h: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
}> {
  const out = {
    provider: process.env.RESEND_API_KEY ? "resend" : "not configured",
    sent24h: 0,
    failed24h: 0,
    lastSuccessAt: null as string | null,
    lastFailureAt: null as string | null,
    lastError: null as string | null,
  };
  try {
    const sql = emailDeliveryDb();
    if (!sql) return out;
    if (!(await ensureEmailDeliveriesTable(sql))) return out;
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const rows = (await sql`SELECT status, COUNT(*) AS n FROM email_deliveries
      WHERE created_at_ms >= ${since} GROUP BY status`) as any[];
    for (const r of rows || []) {
      const n = Number(r?.n) || 0;
      const s = String(r?.status || "");
      if (s === "sent") out.sent24h += n;
      else if (s === "failed") out.failed24h += n;
    }
    const okRow = (await sql`SELECT updated_at_ms FROM email_deliveries
      WHERE status = 'sent' ORDER BY updated_at_ms DESC LIMIT 1`) as any[];
    const okAt = okRow?.[0]?.updated_at_ms;
    out.lastSuccessAt = okAt === undefined || okAt === null ? null : new Date(Number(okAt)).toISOString();
    const badRow = (await sql`SELECT error, updated_at_ms FROM email_deliveries
      WHERE status = 'failed' ORDER BY updated_at_ms DESC LIMIT 1`) as any[];
    const badAt = badRow?.[0]?.updated_at_ms;
    out.lastFailureAt = badAt === undefined || badAt === null ? null : new Date(Number(badAt)).toISOString();
    const err = badRow?.[0]?.error;
    out.lastError = err === undefined || err === null ? null : String(err).slice(0, 200);
  } catch (err) {
    console.warn("[Email] health snapshot failed:", String(err).slice(0, 120));
  }
  return out;
}

// ── Is texting switched on for this business? ────────────────────────────────
// organizations.sms_enabled (migration 0009) defaults to false, and any lookup failure also
// answers false: with the sending number not 10DLC-registered, a text is money spent on a
// message the carrier throws away.
async function smsEnabledForOrg(orgId: string | null | undefined): Promise<boolean> {
  if (!orgId) return false;
  try {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) return false;
    const sql = neon(dbUrl);
    const rows = await sql`SELECT sms_enabled FROM organizations WHERE id = ${orgId} LIMIT 1`;
    const v = (rows[0] as any)?.sms_enabled;
    return v === true || v === 1 || v === "1" || v === "true";
  } catch (err) {
    console.warn("[SMS] sms_enabled lookup failed — treating texting as OFF:", String(err).slice(0, 120));
    return false;
  }
}

// ── One owner notification, email always, text only on opt-in ────────────────
// Every owner-facing event (call summary, voicemail, missed call, callback request, transfer)
// goes through here, so the channels can never drift apart again.
async function deliverOwnerNotification(opts: {
  orgId: string | null;
  smsFrom?: string | null;   // the business line a text would be sent from
  smsTo?: string | null;     // defaults to organizations.phone via getOwnerPhone()
  smsText?: string;
  smsKind?: SmsKind;
  emailSubject: string;
  emailBody: string;
  emailKind?: string;
}): Promise<{ emailed: boolean; smsAttempted: boolean; smsOk: boolean }> {
  let smsAttempted = false;
  let smsOk = false;
  try {
    const wantSms = !!opts.smsFrom && !!opts.smsText && (await smsEnabledForOrg(opts.orgId));
    if (wantSms) {
      const to = opts.smsTo || (opts.orgId ? await getOwnerPhone(opts.orgId) : null);
      if (to) {
        smsAttempted = true;
        const res = await sendSms(smsSenderForOrg(opts.smsFrom), to, opts.smsText as string, opts.smsKind || "owner_alert");
        smsOk = res.ok;
        if (!res.ok) {
          console.warn(
            `[Notify] text to the owner failed (${res.errorCode || res.httpStatus || "no code"}) — ` +
            `the email for this event is the fallback`,
          );
        }
      }
    } else if (opts.smsText) {
      console.log(`[Notify] texting off for this business — "${opts.emailSubject.slice(0, 50)}" goes out by email only`);
    }
  } catch (err) {
    console.warn("[Notify] SMS leg failed:", String(err).slice(0, 140));
  }
  // Email is sent whatever happened above. It is the channel that works, and it is the
  // fallback when an opted-in text is rejected.
  const emailed = await sendEmailNotification(opts.orgId, opts.emailSubject, opts.emailBody, opts.emailKind || opts.smsKind || "notification");
  return { emailed, smsAttempted, smsOk };
}


// The exact consent wording the owner ticks at setup. Stored verbatim on every
// texting_requests row (it is the opt-in evidence we file with the carrier), so this
// string must match the checkbox in src/routes/setup.tsx and site/src/routes/setup.tsx.
const TEXTING_CONSENT_TEXT =
  "I agree to receive call and appointment alert texts from ReceptionAI at this number. " +
  "Message frequency varies. Message & data rates may apply. Reply STOP to opt out, HELP for help. " +
  "Consent is not a condition of purchase. We never share your mobile number with third parties " +
  "or affiliates for marketing.";
// ── Platform alerts (ReceptionAI's own owner, not a customer business) ──────
// Same env-only routing rule as SUPPORT_ALERT_TO: no address is ever hardcoded.
async function platformAlertEmailRecipients(): Promise<string[]> {
  const explicit = (process.env.SUPPORT_ALERT_EMAIL || process.env.SMS_FAILURE_ALERT_EMAIL || "").trim();
  if (explicit) return explicit.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  // Nothing configured: mail the business that owns the platform line (SUPPORT_ALERT_FROM).
  // Derived from the database, never hardcoded — the same rule as SUPPORT_ALERT_TO.
  try {
    const dbUrl = process.env.DATABASE_URL;
    const from = SUPPORT_ALERT_FROM;
    if (!dbUrl || !from) return [];
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT o.email FROM phone_numbers pn
      JOIN organizations o ON o.id = pn.organization_id
      WHERE pn.phone_number = ${from} AND pn.is_active = true
      LIMIT 1`;
    const email = (rows[0] as any)?.email;
    return email ? [String(email)] : [];
  } catch {
    return [];
  }
}

async function emailPlatformAlert(subject: string, body: string, kind: string): Promise<boolean> {
  try {
    const recipients = await platformAlertEmailRecipients();
    if (!recipients.length) {
      console.warn("[Alert] no SUPPORT_ALERT_EMAIL set — platform alert email NOT sent");
      return false;
    }
    let sent = false;
    for (const to of recipients) {
      sent = (await deliverEmail(to, subject, body, kind, null)) || sent;
    }
    return sent;
  } catch (err) {
    console.warn("[Alert] platform alert email failed:", String(err).slice(0, 140));
    return false;
  }
}

// The organization that owns the platform line (SUPPORT_ALERT_FROM). Its sms_enabled flag
// decides whether a platform alert may ALSO be texted; email never depends on it.
async function platformAlertOrgId(): Promise<string | null> {
  try {
    const dbUrl = process.env.DATABASE_URL;
    const from = SUPPORT_ALERT_FROM;
    if (!dbUrl || !from) return null;
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT pn.organization_id FROM phone_numbers pn
      WHERE pn.phone_number = ${from} AND pn.is_active = true
      LIMIT 1`;
    const id = (rows[0] as any)?.organization_id;
    return id ? String(id) : null;
  } catch {
    return null;
  }
}

// One platform alert (ReceptionAI's own owner), email first and text only on opt-in.
// Email is the channel that actually delivers, so it is attempted unconditionally; the text
// is a bonus for a business that turned texting on. Never throws: this runs beside call
// flows, webhooks and health checks.
async function deliverPlatformAlert(opts: {
  subject: string;
  emailBody: string;
  kind: string;
  smsText?: string;
  smsKind?: SmsKind;
}): Promise<{ emailed: boolean; smsAttempted: boolean; smsOk: boolean }> {
  let emailed = false;
  let smsAttempted = false;
  let smsOk = false;
  try {
    emailed = await emailPlatformAlert(opts.subject, opts.emailBody, opts.kind);
  } catch (err) {
    console.warn("[Alert] platform alert email failed:", String(err).slice(0, 140));
  }
  try {
    if (opts.smsText && SUPPORT_ALERT_TO) {
      const orgId = await platformAlertOrgId();
      if (await smsEnabledForOrg(orgId)) {
        smsAttempted = true;
        const res = await sendSms(notificationSmsSender(), SUPPORT_ALERT_TO, opts.smsText, opts.smsKind || "owner_alert");
        smsOk = res.ok;
      } else {
        console.log(`[Alert] texting is off for this business — "${opts.subject.slice(0, 60)}" went out by email only`);
      }
    }
  } catch (err) {
    console.warn("[Alert] platform alert text failed:", String(err).slice(0, 140));
  }
  return { emailed, smsAttempted, smsOk };
}

// ── Email subject/body for a finished call ──────────────────────────────────
// The body is the existing bilingual buildCallSummary() text plus a dashboard link, so the
// email and the text can never disagree about who called, what happened, or when the
// appointment is.
function callEmailSubject(cs: CallState, missed: boolean): string {
  const es = cs.language === "es";
  const label = cs.callerFirstName ? `${cs.callerFirstName} (${cs.callerNumber})` : cs.callerNumber;
  if (missed) return es ? `Llamada perdida de ${label}` : `Missed call from ${label}`;
  const outcome = cs.appointmentBooked
    ? (es ? "cita agendada" : "appointment booked")
    : cs.requestedCallback
      ? (es ? "pidió que lo llamen" : "asked you to call back")
      : cs.appointmentIntent
        ? (es ? "preguntó por una cita" : "asked about an appointment")
        : (es ? "consulta general" : "general inquiry");
  return es ? `Llamada de ${label} — ${outcome}` : `Call from ${label} — ${outcome}`;
}

function callEmailBody(cs: CallState, summary: string): string {
  const es = cs.language === "es";
  return [
    summary,
    "",
    `${es ? "Abrir su panel" : "Open your dashboard"}: ${DASHBOARD_NOTIFY_URL}`,
  ].join("\n");
}

// ── Send email notification (the business owner) ─────────────────────────────
// Returns true only when the provider accepted the message, so a caller can never report a
// send that did not happen. Recipient is organizations.email — the business's own address.
async function sendEmailNotification(
  orgId: string | null,
  subject: string,
  body: string,
  kind = "notification",
): Promise<boolean> {
  try {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      console.warn(`[Email] no DATABASE_URL — "${subject.slice(0, 50)}" NOT sent`);
      return false;
    }
    const sql = neon(dbUrl);
    const rows = await sql`SELECT email FROM organizations WHERE id = ${orgId} LIMIT 1`;
    let orgEmail = (rows[0]?.email as string | undefined) || "";
    if (!orgEmail) {
      // organizations.email is optional and is empty on a self-serve signup, but the person
      // who signed up (users.email) is exactly the owner who must hear that a call happened.
      // Without this fallback the only working notification channel would silently drop it.
      try {
        const ownerRows = await sql`SELECT email FROM users WHERE organization_id = ${orgId} ORDER BY created_at ASC LIMIT 1`;
        orgEmail = (ownerRows[0]?.email as string | undefined) || "";
      } catch {
        /* users shape differs — fall through to the honest "no address" path */
      }
    }
    if (!orgEmail) {
      console.warn(`[Email] org ${String(orgId).slice(0, 8)} has no email address — "${subject.slice(0, 50)}" NOT sent`);
      return false;
    }
    return await deliverEmail(orgEmail, subject, body, kind, orgId);
  } catch (err) {
    console.error("[Email] send failed:", String(err).slice(0, 160));
    return false;
  }
}

// ── Call state tracking ──────────────────────────────────────────────────
interface CallState {
  callerNumber: string;
  toNumber: string;
  dtmfHistory: string[];
  startTime: Date;
  orgId: string | null;
  orgName: string | null;
  // True when the DIALED number is the public demo line (isDemoPhoneNumber) — never inferred
  // from a missing org row. Every demo-scripted branch hangs off this.
  isDemo: boolean;
  // Real prior-visit count from lookupCallerHistory (0 = first-time caller).
  previousVisits?: number;
  callerFirstName?: string;
  callerContactId?: string;
  appointmentIntent: boolean;
  appointmentBooked: boolean;
  language: 'en' | 'es';
  phase: 'language' | 'menu' | 'reschedule_lookup' | 'reschedule_confirm' | 'reschedule_date' | 'reschedule_time' | 'reschedule_final' | 'survey' | 'waitlist' | 'booking_slots';
  answered: boolean;
  callbackSent: boolean;
  rescheduleApptId?: string;
  rescheduleOldDate?: string;
  rescheduleOldTime?: string;
  rescheduleService?: string;
  rescheduleNewDate?: string;
  rescheduleNewTime?: string;
  surveySent: boolean;
  gatherTimeouts: number;
  transferred: boolean;
  transferring: boolean;
  requestedCallback: boolean;
  voicemail: boolean;
  callControlId: string;
  // ── Persistence (create-at-answer, 2026-10-29) ────────────────────────────
  // The conversations row is created when the call is ANSWERED, not at hangup, so anything
  // that happens mid-call — above all a voicemail recording — has a real parent row to point
  // at. convReady is that insert while it is still in flight; every dependent write awaits it.
  conversationId?: string | null;
  convReady?: Promise<void>;
  voicemailAlerted?: boolean;   // owner already got the voicemail SMS (never text twice)
  recordingStored?: boolean;    // a recordings row was actually written for this call
  bookingSlots?: { date: string; time: string; endTime: string }[];
  // The slot the caller actually booked, so the owner's post-call summary can say WHEN.
  bookedSlot?: { date: string; time: string };
  demoTurns?: number;     // demo line: how many answers the caller has heard
  demoNudged?: boolean;   // demo line: the single "take your time" nudge has played
}
const calls = new Map<string, CallState>(); // cid → CallState

// ── One webhook, one action ─────────────────────────────────────────────────
// Telnyx retries a delivery it did not get a fast 200 for, and more than one call-control app is
// attached to this number. `data.id` is the only thing that identifies ONE event, and re-running
// a retried delivery is what re-spoke the menu and re-sent the owner's voicemail email (61 POSTs
// for one 82 s call, 2026-11-21). A duplicate is answered 200 and touches nothing.
const TELNYX_EVENT_TTL_MS = 15 * 60 * 1000;
const telnyxEvents = new Map<string, number>(); // event id → first seen
function telnyxEventSeen(id: string): boolean {
  const now = Date.now();
  if (telnyxEvents.size > 5000) {
    for (const [k, ts] of telnyxEvents) if (now - ts > TELNYX_EVENT_TTL_MS) telnyxEvents.delete(k);
    if (telnyxEvents.size > 5000) telnyxEvents.clear();
  }
  const seen = telnyxEvents.get(id);
  if (seen !== undefined && now - seen < TELNYX_EVENT_TTL_MS) return true;
  telnyxEvents.set(id, now);
  return false;
}

// ── Idempotency guards (demo-line regression, owner report 2026-10-28) ──────
// Telnyx fires `call.speak.ended` once PER speak command. A multi-segment prompt therefore
// armed one DTMF gather per segment (the bilingual greeting armed two at once) and a
// multi-segment goodbye started the hangup timer from the first segment. A single press could
// also be delivered more than once, which replayed the whole response — the "it repeats the
// options after you press" the owner heard. All three are debounced/deduped here.
const gatherArmTimers = new Map<string, ReturnType<typeof setTimeout>>();
const hangupTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastDtmf = new Map<string, { digit: string; ts: number }>();
const gatherActive = new Set<string>();
function armGather(cid: string, opts: any, delayMs = 200): void {
  // One listener at a time: a prompt made of several utterances must not stack up
  // duplicate gathers (each active gather can deliver the same keypress again, which is
  // what made the demo replay a response).
  if (gatherActive.has(cid)) return;
  gatherActive.add(cid);
  const prev = gatherArmTimers.get(cid);
  if (prev) clearTimeout(prev);
  gatherArmTimers.set(cid, setTimeout(() => {
    gatherArmTimers.delete(cid);
    cmd(cid, "gather", opts).catch(() => {});
  }, delayMs));
}
// Called once the last queued utterance has finished playing.
function finishSpeaking(cid: string): void {
  if (pendingHangups.has(cid) || hangupTimers.has(cid)) {
    pendingHangups.delete(cid);
    armHangup(cid, 1200);
  } else {
    // A message is being recorded: no listener, and nothing may be spoken over the caller.
    if (voicemailRecording.has(cid)) return;
    // A menu prompt armed its own listener BEFORE the audio (armMenuListener) and it is still
    // open: it covers the prompt plus the usual 8 s of listening, so arming a second one here
    // would let one press be delivered twice.
    if (gatherActive.has(cid) && promptGathers.has(cid)) return;
    armGather(cid, {
      type: "dtmf",
      minimum_digits: 1,
      maximum_digits: 1,
      timeout_millis: 8000,
    });
  }
}

// ── Listening while the prompt plays (owner report 2026-11-21) ───────────────
// The listener used to be armed only when the LAST `call.speak.ended` arrived, so a digit pressed
// while the menu was still being read was dropped and the caller had to sit through the whole
// menu again — "it's not controlling exactly when I press the number". A menu prompt now arms its
// listener BEFORE the audio, with `initial_timeout_millis` covering the prompt, so a press counts
// the moment it is made. The prompt's own `speak.ended` then finds the listener already open and
// leaves it alone. If Telnyx refuses the early listener, the old behaviour is restored exactly.
const promptGathers = new Set<string>(); // cid → the open listener was armed before its prompt
const MENU_LISTEN_FLOOR_MS = 12000;
// Deliberately generous: over-estimating only delays the silence nudge by a few seconds, while
// under-estimating would end the listener while the caller is still hearing the menu.
function estimatePromptMs(lines: SpokenLine[], lang: string): number {
  let chars = 0;
  let pauses = 0;
  for (const l of lines) {
    if (typeof l === "string") chars += l.length;
    else if (l && typeof l === "object" && l.pauseMs) pauses += l.pauseMs;
  }
  const ms = Math.round(chars * 95) + pauses + TTS_PACING[lang === "es" ? "es" : "en"];
  return Math.max(MENU_LISTEN_FLOOR_MS, Math.min(90000, ms));
}
function armMenuListener(cid: string, lines: SpokenLine[], lang: string): void {
  if (!cid) return;
  if (gatherActive.has(cid) || pendingHangups.has(cid) || hangupTimers.has(cid)) return;
  if (voicemailRecording.has(cid) || endedCalls.has(cid)) return;
  const cover = estimatePromptMs(lines, lang) + 8000;
  gatherActive.add(cid);
  promptGathers.add(cid);
  const prev = gatherArmTimers.get(cid);
  if (prev) clearTimeout(prev);
  gatherArmTimers.set(cid, setTimeout(() => {
    gatherArmTimers.delete(cid);
    cmd(cid, "gather", {
      type: "dtmf",
      minimum_digits: 1,
      maximum_digits: 1,
      initial_timeout_millis: cover,
      timeout_millis: cover,
    }).then((ok) => {
      if (ok) return;
      // Refused: fall back to exactly the old behaviour — listen once the prompt has finished.
      gatherActive.delete(cid);
      promptGathers.delete(cid);
      console.warn(`[Gather] listen-while-speaking refused on call ${cid.slice(-8)} — will arm after the prompt instead`);
    }).catch(() => {
      gatherActive.delete(cid);
      promptGathers.delete(cid);
    });
  }, 60));
}
// A menu answer: listen from the first word, and clear whatever is still queued behind it so the
// answer starts the moment the caller presses instead of after the rest of the menu.
async function speakMenu(cid: string, lines: SpokenLine[], lang: string): Promise<number> {
  armMenuListener(cid, lines, lang);
  return speakLines(cid, lines, lang, { flushFirst: true });
}
async function speakMenuOnly(cid: string, text: string, lang: string): Promise<boolean> {
  armMenuListener(cid, [text], lang);
  return speakOnly(cid, text, lang, { stop: "all" });
}

// ── Calls that have already ended ───────────────────────────────────────────
// Anything still queued (a delayed prompt, a nudge timer) must not be spoken into a dead leg:
// Telnyx refuses it, the voice chain then walks every Spanish voice and logs "every Spanish voice
// was refused — this prompt has no audio" for a prompt nobody could hear (four such false voice
// alarms after Hangup on the owner's 2026-11-21 call).
const endedCalls = new Set<string>();
function markCallEnded(cid: string): void {
  if (!cid) return;
  endedCalls.add(cid);
  if (endedCalls.size > 500) {
    const first = endedCalls.values().next().value;
    if (first) endedCalls.delete(first);
  }
  gatherActive.delete(cid);
  promptGathers.delete(cid);
  const armTimer = gatherArmTimers.get(cid);
  if (armTimer) { clearTimeout(armTimer); gatherArmTimers.delete(cid); }
  const hangTimer = hangupTimers.get(cid);
  if (hangTimer) { clearTimeout(hangTimer); hangupTimers.delete(cid); }
  forgetVoicemailRecording(cid);
  const vPromptTimer = pendingVoicemailPrompts.get(cid);
  if (vPromptTimer) { clearTimeout(vPromptTimer.timer); pendingVoicemailPrompts.delete(cid); }
}
function armHangup(cid: string, delayMs = 1500): void {
  const prev = hangupTimers.get(cid);
  if (prev) clearTimeout(prev);
  hangupTimers.set(cid, setTimeout(() => {
    hangupTimers.delete(cid);
    cmd(cid, "hangup").catch(() => {});
  }, delayMs));
}
const pendingHangups = new Set<string>();
const pendingCallbacks = new Map<string, { orgName: string; language: string; callerNumber: string; businessNumber: string; orgId: string | null }>(); // outbound cid → callback info
// One state per dialled missed-call callback (phase 2, SPEC_CALLBACK_PHASE2.md):
//   prompted  — how many times the menu has been spoken, so silence repeats it ONCE and then closes;
//   pressed   — a key has been handled: nothing may re-arm a gather over the goodbye that follows;
//   outcome   — which branch took the press. Only a transfer still sends the "someone will reach
//               out" text on hangup; a booking sends its own confirmation, an opt-out sends nothing;
//   callState — the real booking conversation press 1 starts, the same one an inbound caller gets.
type CallbackState = {
  orgName: string; language: string; callerNumber: string; businessNumber: string;
  answered: boolean; pressed?: boolean; orgId: string | null;
  prompted?: number;
  outcome?: "transfer" | "optout" | "booked" | null;
  spokenOptOut?: boolean; // a spoken "stop" was honoured: nothing may re-arm a gather
  callState?: CallState | null;
};
const callbackStates = new Map<string, CallbackState>(); // outbound cid → active callback state
const transferStates = new Map<string, { inboundCid: string; ownerPhone: string; callerNumber: string; businessNumber: string; language: string; answered: boolean; orgId: string | null; source: "inbound" | "reminder_call" | "callback" | "forward" }>(); // outbound owner-leg cid → transfer info

// ── Reschedule flow handler ────────────────────────────────────────────────
async function handleReschedulePhase(cid: string, digit: string, cs: CallState): Promise<void> {
  const lang = cs.language || "en";
  const es = lang === "es";

  switch (cs.phase) {
    case "reschedule_lookup": {
      // digits are phone number; look up appointments
      const phone = cs.dtmfHistory.slice(-11).join("");
      if (cs.isDemo) {
        cs.phase = "menu";
        // Never answer a Spanish caller in English (belt and braces: digit 4 on the demo line is
        // now answered before it ever gets here).
        if (es) {
          await speakLines(cid, DEMO_ES.reschedule, "es");
        } else {
          await speakOnly(cid, "I can't look up appointments in demo mode. " + buildShortPrompt("en"), "en");
        }
        return;
      }
      if (phone.length < 10) {
        await speakOnly(cid, es
          ? "Necesito al menos 10 dígitos. Intente de nuevo."
          : "I need at least 10 digits. Please try again.", lang);
        return;
      }
      const apts = await lookupAppointmentsByPhone(phone, cs.orgId);
      if (apts.length === 0) {
        cs.phase = "menu";
        await speakOnly(cid, es
          ? "No encontré citas próximas con ese número. Volviendo al menú principal. " + buildShortPrompt("es")
          : "I couldn't find upcoming appointments for that number. Returning to the main menu. " + buildShortPrompt("en"), lang);
        return;
      }
      const a = apts[0];
      const dt = new Date(a.start_time);
      cs.rescheduleApptId = a.id;
      cs.rescheduleOldDate = dt.toISOString().split("T")[0];
      cs.rescheduleOldTime = dt.toISOString().split("T")[1].substring(0, 5);
      cs.rescheduleService = a.title || a.service_type || "your appointment";
      cs.phase = "reschedule_confirm";
      await speakOnly(cid, es
        ? `Encontré su cita: ${cs.rescheduleService} el ${cs.rescheduleOldDate} a las ${cs.rescheduleOldTime}. Presione 1 para confirmar que desea reprogramar, o 2 para cancelar.`
        : `I found your appointment: ${cs.rescheduleService} on ${cs.rescheduleOldDate} at ${cs.rescheduleOldTime}. Press 1 to confirm you want to reschedule, or 2 to cancel.`, lang);
      return;
    }

    case "reschedule_confirm": {
      if (digit === "1") {
        cs.phase = "reschedule_date";
        await speakOnly(cid, es
          ? "¿Qué fecha funciona mejor? Ingrese mes y día como 4 dígitos. Por ejemplo, 0725 para 25 de julio."
          : "What date works better? Enter month and day as 4 digits. For example, 0725 for July 25th.", lang);
        setTimeout(() => cmd(cid, "gather", { type: "dtmf", minimum_digits: 4, maximum_digits: 4, timeout_millis: 8000 }), 300);
      } else {
        cs.phase = "menu";
        await speakOnly(cid, es
          ? "De acuerdo, no reprogramaré su cita. " + buildShortPrompt("es")
          : "Okay, I won't reschedule your appointment. " + buildShortPrompt("en"), lang);
      }
      return;
    }

    case "reschedule_date": {
      // DTMF date MMDD (4 digits)
      const dateDigits = cs.dtmfHistory.slice(-4).join("");
      const month = parseInt(dateDigits.substring(0, 2));
      const day = parseInt(dateDigits.substring(2, 4));
      const year = new Date().getFullYear();
      if (month < 1 || month > 12 || day < 1 || day > 31) {
        await speakOnly(cid, es
          ? "Fecha inválida. Ingrese mes y día como 4 dígitos, como 0725 para 25 de julio."
          : "Invalid date. Enter month and day as 4 digits, like 0725 for July 25th.", lang);
        return;
      }
      cs.rescheduleNewDate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      cs.phase = "reschedule_time";
      await speakOnly(cid, es
        ? `Entendido, ${cs.rescheduleNewDate}. ¿A qué hora? Ingrese 4 dígitos, como 0930 para las 9:30 AM.`
        : `Got it, ${cs.rescheduleNewDate}. What time? Enter 4 digits, like 0930 for 9:30 AM.`, lang);
      setTimeout(() => cmd(cid, "gather", { type: "dtmf", minimum_digits: 4, maximum_digits: 4, timeout_millis: 8000 }), 300);
      return;
    }

    case "reschedule_time": {
      const timeDigits = cs.dtmfHistory.slice(-4).join("");
      const hour = parseInt(timeDigits.substring(0, 2));
      const min = parseInt(timeDigits.substring(2, 4));
      if (hour < 0 || hour > 23 || min < 0 || min > 59) {
        await speakOnly(cid, es
          ? "Hora inválida. Ingrese 4 dígitos como 0930 para 9:30 AM."
          : "Invalid time. Enter 4 digits like 0930 for 9:30 AM.", lang);
        return;
      }
      cs.rescheduleNewTime = `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
      cs.phase = "reschedule_final";
      await speakOnly(cid, es
        ? `Tengo su cita reprogramada para ${cs.rescheduleNewDate} a las ${cs.rescheduleNewTime}. Presione 1 para confirmar, o 2 para cancelar.`
        : `I have you rescheduled to ${cs.rescheduleNewDate} at ${cs.rescheduleNewTime}. Press 1 to confirm, or 2 to cancel.`, lang);
      return;
    }

    case "reschedule_final": {
      if (digit === "1" && cs.rescheduleApptId && cs.rescheduleNewDate && cs.rescheduleNewTime) {
        await rescheduleAppointment(cs.rescheduleApptId, cs.rescheduleNewDate, cs.rescheduleNewTime);
        cs.appointmentBooked = true;
        cs.bookedSlot = { date: cs.rescheduleNewDate, time: cs.rescheduleNewTime };
        // Notify waitlist for the OLD date (now freed)
        if (cs.rescheduleOldDate && cs.toNumber) {
          notifyFirstWaitlistEntry(cs.orgId!, cs.rescheduleOldDate, cs.toNumber);
        }
        // Send SMS confirmation
        if (cs.callerNumber && cs.toNumber) {
          await sendSms(smsSenderForOrg(cs.toNumber), cs.callerNumber, es
            ? `Su cita ha sido reprogramada para ${cs.rescheduleNewDate} a las ${cs.rescheduleNewTime}. ¡Gracias!`
            : `Your appointment has been rescheduled to ${cs.rescheduleNewDate} at ${cs.rescheduleNewTime}. Thank you!`, "confirmation");
        }
        // Start survey
        cs.phase = "survey";
        await speakOnly(cid, es
          ? "Cita reprogramada exitosamente. Antes de irse — ¿cómo calificaría su experiencia? Presione del 1 al 5, siendo 5 excelente."
          : "Appointment rescheduled successfully. Before you go — how would you rate your experience? Press 1 to 5, 5 being best.", lang);
      } else {
        cs.phase = "menu";
        await speakOnly(cid, es
          ? "No reprogramamos su cita. " + buildShortPrompt("es")
          : "We won't reschedule. " + buildShortPrompt("en"), lang);
      }
      return;
    }

    case "survey": {
      const rating = parseInt(digit);
      if (cs.surveySent) return;
      cs.surveySent = true;
      if (rating >= 1 && rating <= 5) {
        // Store the rating on this caller's most recent conversation. The row for the call in
        // progress does not exist yet (it is INSERTed at hangup), so target the previous
        // conversation for THIS contact rather than the organization's latest one.
        if (cs.orgId) {
          try {
            const dbUrl = process.env.DATABASE_URL;
            if (dbUrl) {
              const sql = neon(dbUrl);
              let contactId: string | null = cs.callerContactId || null;
              if (!contactId) {
                const cRows = await sql`
                  SELECT id FROM contacts
                  WHERE phone = ${cs.callerNumber}
                    AND organization_id = ${cs.orgId}
                  ORDER BY created_at DESC
                  LIMIT 1
                `;
                contactId = (cRows[0]?.id as string) || null;
              }
              if (contactId) {
                // Postgres rejects ORDER BY/LIMIT on UPDATE — scope the subquery instead.
                const rated = await sql`
                  UPDATE conversations
                  SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('rating', ${rating}::int),
                      updated_at = NOW()
                  WHERE id = (
                    SELECT id FROM conversations
                    WHERE organization_id = ${cs.orgId}
                      AND contact_id = ${contactId}
                    ORDER BY created_at DESC
                    LIMIT 1
                  )
                  RETURNING id
                `;
                if (!rated[0]) console.log("[Survey] No earlier conversation for this caller — rating not stored");
              } else {
                console.log("[Survey] Caller has no contact record yet — rating not stored");
              }
            }
          } catch (err) {
            console.warn("[Survey] storing rating failed:", String(err).slice(0, 120));
          }
        }
        if (rating <= 2 && cs.orgId) {
          // Notify owner for poor ratings
          const ownerPhone = await getOwnerPhone(cs.orgId);
          if (ownerPhone && cs.toNumber) {
            // Always the number, never just the first name: with the shared toll-free sender a
            // reply goes to ReceptionAI, so the number in the body is how the owner calls back.
            const callerLabel = cs.callerFirstName
              ? `${cs.callerFirstName} (${cs.callerNumber})`
              : cs.callerNumber;
            await sendSms(smsSenderForOrg(cs.toNumber), ownerPhone,
              `Low rating (${rating}/5) from ${callerLabel}. Please follow up.`, "owner_alert");
          }
        }
      }
      cs.phase = "menu";
      await speakOnly(cid, rating <= 2 ? (es
        ? "Lamento escuchar eso. Alguien lo contactará pronto. Gracias por llamar. ¡Adiós!"
        : "Sorry to hear that. Someone will reach out. Thanks for calling. Goodbye!") : (es
        ? "¡Gracias por su valoración! Que tenga un excelente día. ¡Adiós!"
        : "Thanks for your feedback! Have a great day. Goodbye!"), lang);
      pendingHangups.add(cid);
      // Fallback: force hangup after 4s if speak.ended doesn't trigger
      setTimeout(() => cmd(cid, "hangup"), 4000);
      return;
    }

    case "waitlist": {
      // Use today's date as default
      const today = new Date();
      const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

      if (digit === "1") {
        const name = cs.callerFirstName || "Caller";
        if (cs.orgId && cs.callerNumber) {
          await addToWaitlist(cs.callerNumber, cs.orgId, date, name);
        }
        cs.phase = "menu";
        await speakOnly(cid, es
          ? "Está en la lista de espera. El equipo puede ver que está esperando. Gracias."
          : "You're on the waitlist. The team can see you are waiting. Thank you.", lang);
      } else if (digit === "2") {
        cs.phase = "menu";
        await speakOnly(cid, es
          ? "Entendido. " + buildShortPrompt("es")
          : "Understood. " + buildShortPrompt("en"), lang);
      } else {
        await speakOnly(cid, es
          ? "Disculpe, no entendí. ¿Presione 1 para unirse a la lista de espera, o 2 para intentar otro día?"
          : "Sorry, I didn't catch that. Press 1 to join the waitlist, or 2 to try another day.", lang);
      }
      return;
    }
  }
}



// ── Voice booking helpers ────────────────────────────────────────────────
// Shared timezone + slot-generation + booking logic. Reuses the exact
// business-hours / holiday / buffer rules from the public web widget
// (/api/booking/slots) rather than duplicating them.

// IANA offset (ms) of `tz` at instant `date` as (local − utc).
function getTimezoneOffsetMs(date: Date, tz: string): number {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const parts = dtf.formatToParts(date);
    const get = (t: string) => parseInt(parts.find(p => p.type === t)?.value || "0", 10);
    let h = get("hour");
    if (h === 24) h = 0;
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), h, get("minute"), get("second"));
    return asUtc - date.getTime();
  } catch { return 0; }
}

// Convert an org-local wall-clock "YYYY-MM-DD" + "HH:MM" to a tz-aware UTC Date.
function zonedToUtc(dateStr: string, timeStr: string, tz: string): Date {
  const naive = new Date(`${dateStr}T${timeStr}:00Z`);
  const off1 = getTimezoneOffsetMs(naive, tz);
  let utc = new Date(naive.getTime() - off1);
  const off2 = getTimezoneOffsetMs(utc, tz);
  if (off2 !== off1) utc = new Date(naive.getTime() - off2);
  return utc;
}

async function getOrgTimezone(orgId: string): Promise<string> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return "America/Chicago";
  try {
    const sql = neon(dbUrl);
    const rows = await sql`SELECT timezone FROM organizations WHERE id = ${orgId} LIMIT 1`;
    return (rows[0]?.timezone as string) || "America/Chicago";
  } catch { return "America/Chicago"; }
}

// Resolve the org a public booking request belongs to. The public /book page sends NO org
// id: the real org is resolved here, server-side, from data that exists (see
// src/lib/public-booking-org.ts). A non-uuid value is only ever treated as a slug, because
// `organizations.id` is a uuid — `org_id=demo` threw and 500ed /book for every visitor.
async function resolveBookingOrgForRequest(sql: any, requested: string | null | undefined) {
  return resolvePublicBookingOrg(requested, async (kind, value) => {
    const rows = kind === "id"
      ? await sql`SELECT id, name, phone, email FROM organizations WHERE id = ${value}::uuid LIMIT 1`
      : await sql`SELECT id, name, phone, email FROM organizations WHERE slug = ${value} LIMIT 1`;
    return (rows[0] as PublicBookingOrg) || null;
  });
}

// Generate available slots for one org-local date (same rules as /api/booking/slots).
async function getSlotsForDate(
  orgId: string, date: string, duration = 60, tz?: string,
): Promise<{ date: string; slots: any[]; closed: boolean; holiday?: boolean }> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return { date, slots: [], closed: true };
  const sql = neon(dbUrl);
  const tzName = tz || (await getOrgTimezone(orgId));

  const [y, m, d] = date.split("-").map(Number);
  const dow = String(new Date(Date.UTC(y, m - 1, d)).getUTCDay());

  const hoursRows = await sql`
    SELECT day_of_week, is_closed, open_time, close_time
    FROM business_hours WHERE organization_id = ${orgId} AND day_of_week = ${dow}
    LIMIT 1
  `;
  const bh = hoursRows[0];
  if (!bh || bh.is_closed || !bh.open_time || !bh.close_time) {
    return { date, slots: [], closed: true };
  }

  const holiday = await sql`
    SELECT is_closed, open_time, close_time FROM holiday_overrides
    WHERE organization_id = ${orgId} AND date = ${date}::date LIMIT 1
  `;
  if (holiday[0]?.is_closed) {
    return { date, slots: [], closed: true, holiday: true };
  }
  const openT = holiday[0]?.open_time || bh.open_time;
  const closeT = holiday[0]?.close_time || bh.close_time;

  const dayStart = zonedToUtc(date, "00:00", tzName);
  const nd = new Date(Date.UTC(y, m - 1, d + 1));
  const nextDate = `${nd.getUTCFullYear()}-${String(nd.getUTCMonth() + 1).padStart(2, "0")}-${String(nd.getUTCDate()).padStart(2, "0")}`;
  const nextDayStart = zonedToUtc(nextDate, "00:00", tzName);

  const booked = await sql`
    SELECT start_time, end_time FROM appointments
    WHERE organization_id = ${orgId}
      AND status IN ('confirmed', 'scheduled')
      AND start_time >= ${dayStart.toISOString()}
      AND start_time < ${nextDayStart.toISOString()}
  `;

  const slots: any[] = [];
  const [oh, om] = openT.split(":").map(Number);
  const [ch, cm] = closeT.split(":").map(Number);
  let cur = oh * 60 + om;
  const endM = ch * 60 + cm;
  const buf = 15;

  while (cur + duration <= endM) {
    const st = `${String(Math.floor(cur / 60)).padStart(2, "0")}:${String(cur % 60).padStart(2, "0")}`;
    const et = `${String(Math.floor((cur + duration) / 60)).padStart(2, "0")}:${String((cur + duration) % 60).padStart(2, "0")}`;
    const slotStart = zonedToUtc(date, st, tzName);
    const slotEnd = zonedToUtc(date, et, tzName);

    const conflict = booked.some((b: any) => {
      const bs = new Date(new Date(b.start_time).getTime() - buf * 60000);
      const be = new Date(new Date(b.end_time).getTime() + buf * 60000);
      return slotStart < be && slotEnd > bs;
    });

    if (!conflict) slots.push({ date, time: st, endTime: et, available: true });
    cur += 30;
  }

  return { date, slots, closed: false };
}

// Find the next `count` future slots across upcoming days.
async function findNextAvailableSlots(
  orgId: string, tz: string, count = 4, daysAhead = 14, duration = 60,
): Promise<any[]> {
  const result: any[] = [];
  const now = Date.now();
  const today = new Date();
  for (let i = 0; i < daysAhead && result.length < count; i++) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    let daySlots: any[] = [];
    try { daySlots = (await getSlotsForDate(orgId, dateStr, duration, tz)).slots; } catch { daySlots = []; }
    for (const s of daySlots) {
      if (zonedToUtc(s.date, s.time, tz).getTime() <= now) continue;
      result.push(s);
      if (result.length >= count) break;
    }
  }
  return result;
}

// Human-friendly spoken slot ("Tuesday, October 27 at 9:00 AM").
function formatSlotSpeech(slot: { date: string; time: string }, lang: "en" | "es"): string {
  const [y, m, d] = slot.date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const loc = lang === "es" ? "es-ES" : "en-US";
  const weekday = dt.toLocaleDateString(loc, { weekday: "long", timeZone: "UTC" });
  const month = dt.toLocaleDateString(loc, { month: "long", timeZone: "UTC" });
  const day = dt.getUTCDate();
  const [h, min] = slot.time.split(":").map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const ampm = h >= 12 ? "PM" : "AM";
  const timeStr = `${h12}:${String(min).padStart(2, "0")} ${ampm}`;
  return lang === "es"
    ? `${weekday} ${day} de ${month} a las ${timeStr}`
    : `${weekday}, ${month} ${day} at ${timeStr}`;
}

// Bilingual reminder message (mirrors src/lib/reminders.ts templates).
function buildReminderMessage(
  p: { customerName: string; service: string; date: string; time: string; orgName: string },
  type: string, lang: "en" | "es",
): string {
  if (type === "24h_before") {
    return lang === "es"
      ? `Hola ${p.customerName}, recordatorio: tiene una cita en ${p.orgName} para ${p.service} mañana (${p.date}) a las ${p.time}.`
      : `Hi ${p.customerName}, reminder: you have an appointment at ${p.orgName} for ${p.service} tomorrow (${p.date}) at ${p.time}.`;
  }
  if (type === "2h_before") {
    return lang === "es"
      ? `Hola ${p.customerName}, su cita en ${p.orgName} para ${p.service} es en 2 horas (${p.time}). ¡Le esperamos!`
      : `Hi ${p.customerName}, your appointment at ${p.orgName} for ${p.service} is in 2 hours (${p.time}). See you soon!`;
  }
  return lang === "es"
    ? `Hola ${p.customerName}, esperamos que su cita de ${p.service} en ${p.orgName} haya sido excelente.`
    : `Hi ${p.customerName}, we hope your ${p.service} appointment at ${p.orgName} went well!`;
}

// ── Customer appointment confirmation email ─────────────────────────────────
// Email is the channel that actually reaches a customer today (texting is off by default and
// no text has ever been delivered), and a web booking is the one place we hold an address.
// This is the confirmation the voice line used to promise and never sent.
function buildConfirmationEmail(p: {
  customerName: string; service: string; date: string; time: string;
  orgName: string; orgPhone: string; lang: "en" | "es";
}): { subject: string; body: string } {
  const es = p.lang === "es";
  const slot = formatSlotSpeech({ date: p.date, time: p.time }, p.lang);
  const contact = p.orgPhone
    ? (es ? `Si necesita cambiarla, llame al ${p.orgPhone}.` : `If you need to change it, call ${p.orgPhone}.`)
    : (es ? "Si necesita cambiarla, responda a este correo." : "If you need to change it, just reply to this email.");
  return es ? {
    subject: `Su cita en ${p.orgName} está confirmada`,
    body: [
      `Hola ${p.customerName},`,
      "",
      `Su cita para ${p.service} en ${p.orgName} quedó confirmada para el ${slot}.`,
      "Le enviaremos un recordatorio por correo 24 horas y 2 horas antes de la cita.",
      contact,
      "",
      p.orgName,
    ].join("\n"),
  } : {
    subject: `Your appointment at ${p.orgName} is confirmed`,
    body: [
      `Hi ${p.customerName},`,
      "",
      `Your appointment for ${p.service} at ${p.orgName} is confirmed for ${slot}.`,
      "We'll email you a reminder 24 hours and 2 hours before your appointment.",
      contact,
      "",
      p.orgName,
    ].join("\n"),
  };
}

// ── Owner "new booking" email ─────────────────────────────────────────
// A web booking used to email only the customer, so a booking could land and nobody at the
// business found out without logging in. Every owner event goes out by email (owner decision
// 2026-11-03), so the same booking is reported to the owner. The date and time are the wall
// clock the customer picked — the business's own timezone — and the body names that zone so
// the owner never has to work out the offset.
function buildOwnerBookingEmail(p: {
  customerName: string; customerPhone: string; customerEmail: string;
  service: string; date: string; time: string; tz: string; notes: string;
}): { subject: string; body: string } {
  const slot = formatSlotSpeech({ date: p.date, time: p.time }, "en");
  return {
    subject: `New booking: ${p.service} — ${p.date} ${p.time}`,
    body: [
      "Someone just booked an appointment on your website.",
      "",
      `Customer: ${p.customerName}`,
      `Phone: ${p.customerPhone}`,
      `Email: ${p.customerEmail || "not provided"}`,
      `Service: ${p.service}`,
      `When: ${slot} (${p.tz})`,
      `Notes: ${p.notes || "none"}`,
      "",
      `Open your dashboard: ${DASHBOARD_NOTIFY_URL}`,
    ].join("\n"),
  };
}

// Schedule reminder rows for a newly booked appointment (same as calendar/book).
async function scheduleRemindersInline(p: {
  appointmentId: string; organizationId: string; customerName: string; customerPhone: string;
  service: string; date: string; time: string; orgName: string; orgPhone: string; tz: string;
  lang: "en" | "es"; customerEmail?: string;
}): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  try {
    const sql = neon(dbUrl);
    // The inserts below rely on the (appointment_id, reminder_type) unique index, so it is
    // created before the first one runs rather than assuming the migration landed.
    await ensureReminderClaimSchema(sql);
    const apptTime = zonedToUtc(p.date, p.time, p.tz);
    const reminders = [
      { type: "24h_before", at: apptTime.getTime() - 24 * 3600 * 1000 },
      { type: "2h_before", at: apptTime.getTime() - 2 * 3600 * 1000 },
      { type: "follow_up", at: apptTime.getTime() + 1 * 3600 * 1000 },
    ];
    const now = Date.now();
    for (const r of reminders) {
      if (r.at <= now) continue;
      const msg = buildReminderMessage(p, r.type, p.lang);
      const customerEmail = String(p.customerEmail || "").trim();
      // With an address on file the reminder goes out by email, so the row records that
      // channel (and the cron can reach the customer without a text).
      await sql`
        INSERT INTO appointment_reminders
          (id, appointment_id, organization_id, reminder_type, scheduled_at, status, channel,
           recipient_phone, recipient_email, message_body)
        VALUES
          (gen_random_uuid(), ${p.appointmentId}, ${p.organizationId}, ${r.type},
           ${new Date(r.at).toISOString()}, 'pending', ${customerEmail ? "email" : "sms"},
           ${p.customerPhone}, ${customerEmail || null}, ${msg})
        ON CONFLICT (appointment_id, reminder_type) DO NOTHING
      `;
    }
    // The reminder CALL (owner 2026-11-17). A caller who books by phone leaves no email, so
    // the rows above never reach them; this one is dialled instead. 24 hours out, 'voice'.
    if (String(p.customerPhone || "").trim()) {
      const callAt = apptTime.getTime() - 24 * 3600 * 1000;
      if (callAt > now) {
        await sql`
          INSERT INTO appointment_reminders
            (id, appointment_id, organization_id, reminder_type, scheduled_at, status, channel,
             recipient_phone, recipient_email, message_body)
          VALUES
            (gen_random_uuid(), ${p.appointmentId}, ${p.organizationId}, '24h_call',
             ${new Date(callAt).toISOString()}, 'pending', 'voice',
             ${String(p.customerPhone).trim()}, NULL, NULL)
          ON CONFLICT (appointment_id, reminder_type) DO NOTHING
        `;
      }
    }
    const next = await sql`
      SELECT MIN(scheduled_at) as next_at FROM appointment_reminders
      WHERE appointment_id = ${p.appointmentId} AND status = 'pending'
    `;
    if (next[0]?.next_at) {
      await sql`UPDATE appointments SET next_reminder_at = ${next[0].next_at}, updated_at = NOW() WHERE id = ${p.appointmentId}`;
    }
  } catch (err) {
    console.error("[Reminders] schedule failed:", String(err).slice(0, 120));
    // Nothing was scheduled, so this customer will hear nothing and nobody would know.
    // The same platform alert channel the balance watchdog uses, so it lands in the team's
    // inbox rather than dying in a log line.
    void emailPlatformAlert(
      `Reminders were not scheduled for a booking (${p.appointmentId})`,
      [
        "A booking was saved but its reminder rows could not be scheduled.",
        "",
        `Appointment: ${p.appointmentId}`,
        `Organization: ${p.organizationId}`,
        `Customer: ${p.customerName}`,
        `Service: ${p.service} on ${p.date} at ${p.time} (${p.tz})`,
        "",
        `Error: ${String(err).slice(0, 300)}`,
        "",
        "The customer will not be reminded automatically. Schedule the reminders by hand.",
      ].join("\n"),
      "reminder_schedule_failed",
    ).catch(() => {});
  }
}

// Shared appointment insert (reused by voice booking; mirrors /api/booking + calendar/book).
async function createVoiceBooking(p: {
  orgId: string; name: string; phone: string; date: string; time: string; endTime: string;
  service: string; tz: string; lang: "en" | "es"; orgName: string; fromNumber: string;
  isDemo?: boolean;
}): Promise<{ success: boolean; appointmentId?: string; error?: string }> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return { success: false, error: "DB not configured" };
  try {
    const sql = neon(dbUrl);
    const startUtc = zonedToUtc(p.date, p.time, p.tz);
    const endUtc = zonedToUtc(p.date, p.endTime, p.tz);

    let contactId = "";
    const existing = await sql`SELECT id, first_name FROM contacts WHERE organization_id = ${p.orgId} AND phone = ${p.phone} LIMIT 1`;
    if (existing[0]) {
      contactId = existing[0].id;
      await sql`
        UPDATE contacts SET
          first_name = COALESCE(NULLIF(first_name, ''), ${p.name}),
          preferred_language = ${p.lang},
          updated_at = NOW()
        WHERE id = ${contactId}
      `;
    } else {
      const c = await sql`
        INSERT INTO contacts (id, organization_id, first_name, last_name, phone, preferred_language, created_at, updated_at)
        VALUES (gen_random_uuid(), ${p.orgId}, ${p.name}, '', ${p.phone}, ${p.lang}, NOW(), NOW())
        RETURNING id
      `;
      contactId = c[0]?.id;
    }
    if (!contactId) return { success: false, error: "Contact creation failed" };

    const title = `${p.service} - ${p.name}`;
    const appt = await sql`
      INSERT INTO appointments
        (id, organization_id, contact_id, title, start_time, end_time, timezone, service_type, status, created_at, updated_at, is_demo)
      VALUES
        (gen_random_uuid(), ${p.orgId}, ${contactId}, ${title},
         ${startUtc.toISOString()}, ${endUtc.toISOString()}, ${p.tz},
         ${p.service}, 'confirmed', NOW(), NOW(), ${p.isDemo === true})
      RETURNING id
    `;
    const apptId = appt[0]?.id;
    if (!apptId) return { success: false, error: "Appointment creation failed" };

    await scheduleRemindersInline({
      appointmentId: apptId, organizationId: p.orgId, customerName: p.name,
      customerPhone: p.phone, service: p.service, date: p.date, time: p.time,
      orgName: p.orgName, orgPhone: p.fromNumber, tz: p.tz, lang: p.lang,
    });

    const confirmation = p.lang === "es"
      ? `Hola ${p.name}, su cita para ${p.service} el ${p.date} a las ${p.time} queda confirmada. Le enviaremos un recordatorio antes de su visita. ¿Preguntas? Llame al ${p.fromNumber}.`
      : `Hi ${p.name}, your appointment for ${p.service} on ${p.date} at ${p.time} is confirmed. We'll send a reminder before your visit. Questions? Call ${p.fromNumber}.`;
    // Booking confirmations are texts too: skipped entirely unless this business opted into
    // texting, so no money is spent on a message the carrier would throw away.
    if (p.fromNumber && p.phone && (await smsEnabledForOrg(p.orgId))) {
      await sendSms(smsSenderForOrg(p.fromNumber), p.phone, confirmation, "confirmation");
    }

    return { success: true, appointmentId: apptId };
  } catch (err) {
    console.error("[Voice Booking] create failed:", String(err).slice(0, 150));
    return { success: false, error: String(err).slice(0, 100) };
  }
}

// Entry point for digit "1" on a live org: offer slots over DTMF.
async function startVoiceBooking(cid: string, cs: CallState): Promise<void> {
  const lang = cs.language || "en";
  const es = lang === "es";
  if (!cs.orgId) return;
  try {
    const tz = await getOrgTimezone(cs.orgId);
    const slots = await findNextAvailableSlots(cs.orgId, tz, 4, 14, 60);
    if (slots.length === 0) {
      cs.phase = "waitlist";
      await speakOnly(cid, es
        ? "No hay citas disponibles en este momento. ¿Le gustaría unirse a la lista de espera? El equipo verá que está esperando. Presione 1 para sí, 2 para volver al menú."
        : "No appointments available right now. Would you like to join the waitlist? The team will see you are waiting. Press 1 for yes, 2 to return to the menu.", lang);
      return;
    }
    cs.bookingSlots = slots;
    cs.phase = "booking_slots";
    let msg = "";
    if (es) {
      msg = "Estos son los próximos horarios disponibles. ";
      slots.forEach((s, i) => { msg += `Opción ${i + 1}: ${formatSlotSpeech(s, "es")}. `; });
      msg += "Presione 1, 2, 3 o 4 para reservar, o 9 para hablar con el equipo.";
    } else {
      msg = "Here are the next available times. ";
      slots.forEach((s, i) => { msg += `Option ${i + 1}: ${formatSlotSpeech(s, "en")}. `; });
      msg += "Press 1, 2, 3, or 4 to book, or 9 to speak with the team.";
    }
    await speakOnly(cid, msg, lang);
  } catch (err) {
    console.error("[Voice Booking] slot fetch failed:", String(err).slice(0, 150));
    cs.phase = "waitlist";
    await speakOnly(cid, es
      ? "No pude consultar la disponibilidad en este momento. ¿Le gustaría unirse a la lista de espera? Presione 1 para sí, 2 para volver al menú."
      : "I couldn't check availability right now. Would you like to join the waitlist? Press 1 for yes, 2 to return to the menu.", lang);
  }
}

// Handle DTMF selections during the booking slot-offer phase.
async function handleBookingPhase(cid: string, digit: string, cs: CallState): Promise<void> {
  const lang = cs.language || "en";
  const es = lang === "es";
  const slots = cs.bookingSlots || [];

  if (digit >= "1" && digit <= "4") {
    const slot = slots[parseInt(digit, 10) - 1];
    if (!slot) {
      await speakOnly(cid, es ? "Opción no válida. " : "Invalid option. ", lang);
      return;
    }
    if (!cs.orgId) return;
    const name = cs.callerFirstName || "Caller";
    const tz = await getOrgTimezone(cs.orgId);
    const result = await createVoiceBooking({
      orgId: cs.orgId, name, phone: cs.callerNumber,
      date: slot.date, time: slot.time, endTime: slot.endTime,
      service: "General Service", tz, lang, orgName: cs.orgName || "our team", fromNumber: cs.toNumber,
      isDemo: cs.isDemo === true,
    });
    if (result.success) {
      cs.appointmentBooked = true;
      cs.bookedSlot = { date: slot.date, time: slot.time };
      cs.phase = "menu";
      await speakOnly(cid, es
        ? `Su cita quedó reservada para ${formatSlotSpeech(slot, "es")}. ¡Le esperamos! ¡Gracias! ¡Adiós!`
        : `Your appointment is booked for ${formatSlotSpeech(slot, "en")}. We'll see you then. Thank you! Goodbye!`, lang);
      pendingHangups.add(cid);
    } else {
      cs.phase = "waitlist";
      await speakOnly(cid, es
        ? "Lo siento, no pudimos completar su reserva. ¿Le gustaría unirse a la lista de espera? Presione 1 para sí, 2 para volver al menú."
        : "Sorry, we couldn't complete your booking. Would you like to join the waitlist? Press 1 for yes, 2 to return to the menu.", lang);
    }
    return;
  }

  if (digit === "9") {
    cs.phase = "menu";
    await transferToOwner(cid, cs);
    return;
  }

  await speakOnly(cid, es
    ? "Disculpe, presione 1, 2, 3 o 4 para reservar, o 9 para hablar con el equipo."
    : "Sorry, press 1, 2, 3, or 4 to book, or 9 to speak with the team.", lang);
}

// ── Cancelled service (owner 2026-11-20, cancellation-flow-spec.md) ────────
// A number whose subscription has ended is NOT an AI line any more. `number_lifecycle` says what
// it is instead: a forward to the number the customer gave us (for 30 days after the paid month),
// or the short out-of-service message (14 days, then the number is released). The row is written
// by the sweep the moment service actually ends, so nothing here fires for a live business.
async function getCancellationDisposition(toNumber: string) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return null;
  try {
    return await readNumberDisposition(neon(dbUrl) as any, normalizeE164(toNumber));
  } catch {
    // A missing table must never stop a live business's phone from working.
    return null;
  }
}

/** True once this org's service has ended — reminders and callbacks stop dialling for it. */
async function orgServiceEndedFlag(orgId: string): Promise<boolean> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return false;
  try {
    const rows = await neon(dbUrl)`SELECT service_ended_at FROM organizations WHERE id = ${orgId} LIMIT 1`;
    return Boolean((rows as any[])[0]?.service_ended_at);
  } catch {
    return false;
  }
}

/**
 * One email to the owner about one cancelled business. Goes to the org's owner account (and the
 * team inbox), so "the owner gets an email when a number is released" is true for a customer who
 * has already stopped logging in.
 */
async function notifyCancellationOwner(orgId: string, subject: string, body: string): Promise<boolean> {
  const dbUrl = process.env.DATABASE_URL;
  let ownerEmail: string | null = null;
  let orgName = "a business";
  if (dbUrl) {
    try {
      const sql = neon(dbUrl);
      const rows = await sql`
        SELECT u.email, o.name
        FROM organizations o
        LEFT JOIN users u ON u.organization_id = o.id AND u.role = 'owner'
        WHERE o.id = ${orgId}
        ORDER BY u.created_at
        LIMIT 1
      `;
      ownerEmail = (rows as any[])[0]?.email || null;
      orgName = (rows as any[])[0]?.name || orgName;
    } catch { /* fall through to the team inbox */ }
  }
  const text = `${body}\n\nBusiness: ${orgName}\nOrganization: ${orgId}`;
  let ok = false;
  if (ownerEmail) ok = await deliverEmail(ownerEmail, subject, text, "billing", orgId);
  const teamOk = await deliverEmail(SUPPORT_INBOX, `[Owner copy] ${subject}`, text, "billing", orgId);
  if (!ok && !teamOk) console.error(`[Cancellation] org ${orgId}: the "${subject}" email did NOT send`);
  return ok || teamOk;
}

/** Release one number at Telnyx. Idempotent at the caller: the row is claimed first. */
async function releaseTelnyxNumber(number: { phoneE164: string; telnyxNumberId: string | null }): Promise<{ ok: boolean; note?: string }> {
  const key = process.env.TELNYX_API_KEY || "";
  if (!key) return { ok: false, note: "TELNYX_API_KEY is not set — nothing was released" };
  try {
    let id = number.telnyxNumberId || "";
    if (!id) {
      // The demo line and some older rows have no telnyx_number_id; look it up by number.
      const found = await fetch(`${TELNYX}/phone_numbers?filter[phone_number]=${encodeURIComponent(number.phoneE164)}`, { headers: th() });
      const data = (await found.json().catch(() => ({}))) as any;
      id = data?.data?.[0]?.id || "";
    }
    if (!id) return { ok: false, note: "no Telnyx number id — nothing was released" };
    const res = await fetch(`${TELNYX}/phone_numbers/${id}`, { method: "DELETE", headers: th() });
    if (res.ok || res.status === 404) {
      return { ok: true, note: res.status === 404 ? "already gone at Telnyx" : "released at Telnyx" };
    }
    const text = await res.text().catch(() => "");
    return { ok: false, note: `Telnyx answered ${res.status}: ${text.slice(0, 200)}` };
  } catch (err) {
    return { ok: false, note: `Telnyx could not be reached (${String(err).slice(0, 100)})` };
  }
}

/**
 * The cancellation sweep, on the same in-process timer as the reminders. It ends service when the
 * paid month is over, releases numbers whose out-of-service window has closed, and tells the owner
 * when a customer's data is past 90 days. It never releases a ported number, never releases one for
 * a business that is still active, and never touches the demo line.
 */
async function runCancellationSweep(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  try {
    const sql = neon(dbUrl);
    const r = await processCancellationLifecycle({
      sql: sql as any,
      releaseNumber: releaseTelnyxNumber,
      notify: notifyCancellationOwner,
      skipNumbers: DEMO_PHONE_NUMBER ? [DEMO_PHONE_NUMBER] : [],
    });
    if (r.ended || r.released || r.blocked || r.failed || r.dueForDeletion || r.error) {
      console.log(`[Cancellation] sweep ${new Date().toISOString()} ended=${r.ended} released=${r.released} blocked=${r.blocked} failed=${r.failed} dueForDeletion=${r.dueForDeletion}${r.error ? ` error=${r.error}` : ""}`);
    }
  } catch (err) {
    console.error("[Cancellation] sweep failed:", String(err).slice(0, 200));
  }
}

// ── Missed call auto-callback ─────────────────────────────────────────────
// ── Auto-callback safety ─────────────────────────────────────────────────────
// A number that belongs to one of our businesses (the demo line included) is never dialled back
// automatically. On 2026-12-10 the demo line and a business line traded an automatic callback every
// two minutes for half an hour: each side saw the other's callback as a missed call and called it
// straight back, and the owner was emailed on every round. The loop only ends if we refuse to dial
// our own numbers.
async function isOwnPhoneNumber(phone: string): Promise<boolean> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl || !phone) return false;
  try {
    const sql = neon(dbUrl);
    const rows = await sql`SELECT 1 FROM phone_numbers WHERE phone_number = ${phone} LIMIT 1`;
    return rows.length > 0;
  } catch {
    return false; // a read failure must never silence a legitimate callback
  }
}

// Second belt: at most 3 automatic callbacks to one number an hour, and never twice inside five
// minutes. A caller whose line forwards back into a receptionist cannot start a loop either.
const recentAutoCallbacks = new Map<string, number[]>();
function callbackRateAllows(phone: string): boolean {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const stamps = (recentAutoCallbacks.get(phone) || []).filter((t) => now - t < hour);
  if (stamps.length >= 3) {
    recentAutoCallbacks.set(phone, stamps);
    return false;
  }
  if (stamps.length && now - stamps[stamps.length - 1] < 5 * 60 * 1000) {
    recentAutoCallbacks.set(phone, stamps);
    return false;
  }
  stamps.push(now);
  recentAutoCallbacks.set(phone, stamps);
  return true;
}

function scheduleCallback(cs: CallState): void {
  if (!cs.toNumber || !cs.callerNumber) return;
  const webhookUrl = `https://${process.env.HOST || "localhost:3000"}/api/telnyx/voice`;

  setTimeout(async () => {
    // A business whose subscription has ended is not calling anyone back (owner 2026-11-20).
    if (cs.orgId && (await orgServiceEndedFlag(cs.orgId))) {
      console.log(`[Callback] skipped — service for org ${cs.orgId} has ended`);
      return;
    }
    // The contact row decides two things before we dial: whether this caller pressed 9 on any
    // automated call (the store the reminder sweep reads), and which language to speak — a caller
    // we already know prefers Spanish gets the Spanish menu, not the English default.
    const prefs = cs.orgId ? await callerCallPrefs(cs.orgId, cs.callerNumber) : null;
    if (prefs?.optedOut) {
      console.log(`[Callback] skipped — ${String(cs.callerNumber).slice(-4)} opted out of automated calls`);
      return;
    }
    const lang = prefs?.preferredLanguage === "es" ? "es" : (cs.language || "en");
    if (await isOwnPhoneNumber(cs.callerNumber)) {
      console.log(`[Callback] skipped — ${String(cs.callerNumber).slice(-4)} is one of our own numbers`);
      return;
    }
    if (!callbackRateAllows(cs.callerNumber)) {
      console.log(`[Callback] skipped — too many automatic callbacks to ${String(cs.callerNumber).slice(-4)} this hour`);
      return;
    }
    const outboundCid = await dialOutbound(cs.callerNumber, cs.toNumber, webhookUrl);
    if (outboundCid) {
      pendingCallbacks.set(outboundCid, {
        orgName: cs.orgName || "our team",
        language: lang,
        callerNumber: cs.callerNumber,
        businessNumber: cs.toNumber,
        orgId: cs.orgId,
      });
      console.log(`[Callback] Scheduled callback to ${cs.callerNumber} (cid: ${outboundCid.slice(-8)})`);
    }
  }, 2 * 60 * 1000); // 2 minutes
}

// What this caller's contact row says before we dial a callback: opted out of automated calls, and
// which language they prefer. A press-9 on any earlier automated call is honoured here, and a known
// Spanish speaker hears the Spanish menu. A read failure must never silence a legitimate callback,
// so it answers "not opted out, no preference".
async function callerCallPrefs(
  orgId: string, phone: string,
): Promise<{ optedOut: boolean; preferredLanguage: string | null }> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return { optedOut: false, preferredLanguage: null };
  try {
    const sql = neon(dbUrl);
    const rows = await sql`SELECT reminder_calls_opt_out, preferred_language FROM contacts WHERE organization_id = ${orgId} AND phone = ${phone} LIMIT 1`;
    return {
      optedOut: rows[0]?.reminder_calls_opt_out === true,
      preferredLanguage: (rows[0]?.preferred_language as string) || null,
    };
  } catch {
    return { optedOut: false, preferredLanguage: null };
  }
}

// ── Missed-call callback menu (phase 2, owner-approved 11-20) ───────────────
// 1 books a real appointment, 3 reaches the business, 9 stops these calls. EN and ES carry the
// same three offers — the Spanish path is not a stub. `speakLines` splits the prompt into its
// sentences, so the pacing of phase 1 is unchanged and the gather still arms on the last segment.
function callbackMenuLines(cb: { orgName: string; language: string }): string[] {
  return cb.language === "es"
    ? [`Hola, somos ${cb.orgName}. Disculpe que no pudimos atender su llamada. Presione 1 para agendar una cita, presione 3 para hablar con nosotros ahora, o presione 9 para no recibir más llamadas.`]
    : [`Hi, this is ${cb.orgName}. Sorry we missed your call. Press 1 to book an appointment, press 3 to speak with us now, or press 9 to stop these calls.`];
}
function callbackRepeatLine(lang: string): string {
  return lang === "es"
    ? "Presione 1 para agendar, 3 para hablar con nosotros, o 9 para no recibir más llamadas."
    : "Press 1 to book, 3 to speak with us, or 9 to stop these calls.";
}
function callbackGoodbyeLine(lang: string): string {
  return lang === "es" ? "Gracias por su tiempo. Adiós." : "Thanks for your time. Goodbye.";
}

// The transfer machinery takes a CallState; a callback leg has none of its own, so this is the same
// minimal one the reminder-call transfer builds for option 3. Every value comes from the state
// captured at dial time — nothing is re-read from the database.
function callbackCallState(cb: CallbackState, cid: string): CallState {
  return {
    callerNumber: cb.callerNumber,
    toNumber: cb.businessNumber,
    dtmfHistory: ["3"],
    startTime: new Date(),
    orgId: cb.orgId,
    orgName: cb.orgName,
    isDemo: false,
    previousVisits: 0,
    appointmentIntent: false,
    appointmentBooked: false,
    language: cb.language,
    phase: "menu",
    answered: true,
    callbackSent: true,
    surveySent: false,
    gatherTimeouts: 0,
    transferred: false,
    transferring: false,
    requestedCallback: false,
    voicemail: false,
    callControlId: cid,
  };
}

// ── Record a transfer outcome (never breaks the call) ──────────────────
// One row per transfer attempt in transfer_events (migration 0013) so the dashboard's
// "Call outcomes" page can show whether the owner actually reached the caller. This runs
// inside a live call, so it can never throw: a failed write is one log line and the call
// carries on. `source` says whether the caller pressed 3 on the main line, on a reminder call, or
// on a missed-call callback (`callback`, phase 2). The column is plain text — no constraint to
// migrate — so the new value needs no DDL, only this union.
let transferEventsTableReady: Promise<boolean> | null = null;
// Create transfer_events on first use — the same pattern 0008/0010 use, so a deploy records
// transfers before the migration has been applied by hand. One attempt per process.
function ensureTransferEventsTable(sql: any): Promise<boolean> {
  if (!transferEventsTableReady) {
    transferEventsTableReady = (async () => {
      try {
        await sql`
          CREATE TABLE IF NOT EXISTS transfer_events (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            organization_id uuid NOT NULL,
            conversation_id uuid NULL,
            caller_number text NULL,
            target_number text NULL,
            outcome text NOT NULL,
            language text NOT NULL DEFAULT 'en',
            source text NOT NULL DEFAULT 'inbound',
            created_at timestamptz NOT NULL DEFAULT NOW()
          )
        `;
        await sql`
          CREATE INDEX IF NOT EXISTS transfer_events_org_created_idx
            ON transfer_events (organization_id, created_at DESC)
        `;
        return true;
      } catch (err) {
        console.warn("[Transfer] table ensure skipped:", String(err).slice(0, 120));
        transferEventsTableReady = null; // retry on the next transfer
        return false;
      }
    })();
  }
  return transferEventsTableReady;
}

async function recordTransferEvent(ev: {
  organizationId: string | null;
  callerNumber: string | null;
  targetNumber: string | null;
  outcome: "bridged" | "missed" | "failed" | "no_target";
  language: string | null;
  source: "inbound" | "reminder_call" | "callback" | "forward";
}): Promise<void> {
  if (!ev.organizationId) return;
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  try {
    const sql = neon(dbUrl);
    await ensureTransferEventsTable(sql);
    await sql`
      INSERT INTO transfer_events
        (organization_id, caller_number, target_number, outcome, language, source)
      VALUES (${ev.organizationId}, ${ev.callerNumber || null}, ${ev.targetNumber || null},
              ${ev.outcome}, ${ev.language || "en"}, ${ev.source})
    `;
  } catch (err) {
    console.error("[Transfer] outcome write failed:", String(err).slice(0, 160));
  }
}

// ── Real "talk to the owner" transfer ──────────────────────────────────
async function transferToOwner(
  cid: string,
  cs: CallState,
  source: "inbound" | "reminder_call" | "callback" = "inbound"
): Promise<void> {
  const es = cs.language === "es";
  cs.requestedCallback = true;
  const transferNumber = cs.orgId ? await getTransferNumber(cs.orgId) : null;
  if (!transferNumber || !cs.toNumber) {
    // No transfer number configured — nobody to ring. Record it, then end the call gracefully.
    await recordTransferEvent({
      organizationId: cs.orgId,
      callerNumber: cs.callerNumber,
      targetNumber: null,
      outcome: "no_target",
      language: cs.language,
      source,
    });
    await speakOnly(cid, es
      ? "Gracias. No hay nadie disponible en este momento, pero le avisaremos al equipo y alguien lo contactará pronto."
      : "Thanks. No one is available right now, but we'll let the team know and someone will reach out shortly.", cs.language);
    pendingHangups.add(cid);
    return;
  }
  cs.transferring = true;
  await speakOnly(cid, es
    ? "Transfiriendo ahora. Por favor espere."
    : "Transferring now. Please hold.", cs.language);

  const webhookUrl = `https://${process.env.HOST || "localhost:3000"}/api/telnyx/voice`;
  const ownerCid = await dialOutbound(transferNumber, cs.toNumber, webhookUrl);
  if (!ownerCid) {
    // Telnyx refused the dial (or there is no line to dial from): nobody was rung.
    await recordTransferEvent({
      organizationId: cs.orgId,
      callerNumber: cs.callerNumber,
      targetNumber: transferNumber,
      outcome: "failed",
      language: cs.language,
      source,
    });
    cs.transferring = false;
    cs.transferred = false;
    await speakOnly(cid, es
      ? "Lo siento, no pudimos comunicarnos con el equipo. Le avisaremos y alguien lo contactará pronto."
      : "Sorry, we couldn't reach the team. We'll let them know and someone will reach out shortly.", cs.language);
    pendingHangups.add(cid);
    await deliverOwnerNotification({
      orgId: cs.orgId,
      smsFrom: cs.toNumber,
      smsTo: transferNumber,
      smsText: es
        ? `Un llamador (${cs.callerNumber}) pidio hablar con usted y no pudimos transferir la llamada. Por favor devuelva la llamada.`
        : `A caller (${cs.callerNumber}) asked to speak with you and the transfer failed. Call them back.`,
      smsKind: "owner_alert",
      emailSubject: es
        ? `Un llamador quiere hablar con usted: ${cs.callerNumber}`
        : `A caller wants to speak with you: ${cs.callerNumber}`,
      emailBody: [
        es
          ? `Un llamador (${cs.callerNumber}) pidio hablar con usted y no pudimos transferir la llamada. Por favor devuelva la llamada.`
          : `A caller (${cs.callerNumber}) asked to speak with you and the transfer failed. Call them back.`,
        "",
        `${es ? "Abrir su panel" : "Open your dashboard"}: ${DASHBOARD_NOTIFY_URL}`,
      ].join("\n"),
      emailKind: "transfer_alert",
    });
    return;
  }
  transferStates.set(ownerCid, {
    inboundCid: cid,
    ownerPhone: transferNumber,
    callerNumber: cs.callerNumber,
    businessNumber: cs.toNumber,
    language: cs.language,
    answered: false,
    orgId: cs.orgId,
    source,
  });
  console.log(`[Transfer] Dialed owner ${transferNumber} (leg ${ownerCid.slice(-8)}) for caller ${cs.callerNumber}`);
}

// ── Resolve the transfer number for an org (transfer_number → owner phone) ──
async function getTransferNumber(orgId: string): Promise<string | null> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return null;
  const sql = neon(dbUrl);
  // 1) organizations.transfer_number (explicit override)
  try {
    const rows = await sql`SELECT transfer_number FROM organizations WHERE id = ${orgId} LIMIT 1`;
    const tn = (rows[0] as any)?.transfer_number;
    if (tn) return tn;
  } catch { /* column may not exist yet */ }
  // 2) owner notification phone — organizations.phone (fallback)
  return getOwnerPhone(orgId);
}

// ── Get the owner's notification phone number ───────────────────────────
// Reads organizations.phone — the number the org configured in Settings.
// It deliberately does NOT read users.phone: the users table has NO phone
// column, so the old `SELECT phone FROM users ... AND role = 'owner'` threw on
// every single call, the catch below swallowed the error and returned null, and
// every owner notification path silently no-oped (post-call summary SMS,
// voicemail alert, low-rating alert, and the owner-transfer fallback number).
// One organization row per tenant, and its phone is the owner's own number.
// Returns E.164 (Telnyx requirement): what is stored is whatever the owner typed.
async function getOwnerPhone(orgId: string): Promise<string | null> {
  try {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) return null;
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT phone FROM organizations
      WHERE id = ${orgId}
      LIMIT 1
    `;
    const raw = (rows[0] as any)?.phone;
    const digits = raw ? String(raw).replace(/\D/g, "") : "";
    if (!digits) return null;
    return digits.length === 10 ? `+1${digits}` : `+${digits}`;
  } catch (err) {
    console.warn("[OwnerPhone] lookup failed:", String(err).slice(0, 120));
    return null;
  }
}

// ── Send SMS via Telnyx — delivery-tracked ─────────────────────────────────
// This used to be fire-and-forget: it awaited the POST, threw the response away, and
// logged "Sent" whatever Telnyx said. Every outbound SMS failed for a week (36 sent,
// 36 failed, 0 delivered — Telnyx error 40010, "the sending number is not
// 10DLC-registered") and nobody knew, because nothing recorded the outcome.
//
// Now the POST response is inspected, every message is written to `sms_deliveries`,
// the Telnyx delivery webhook (message.sent / message.finalized) flips that row, and a
// failure mails the owner — the broken channel cannot carry its own alarm.
//
// It still never throws and never requires a caller to check anything: existing call
// sites behave exactly as before, they just leave a trail behind.
type SmsKind = "summary" | "confirmation" | "reminder" | "followup" | "owner_alert" | "callback" | "other";
type SmsDeliveryStatus = "queued" | "delivered" | "failed";

interface SmsSendResult {
  ok: boolean;              // the POST was accepted (2xx)
  messageId: string | null; // Telnyx message id — the key the delivery webhook updates
  status: SmsDeliveryStatus;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  parts: number;
  persisted: boolean;       // false = no DB, so this delivery was NOT recorded
}

// Telnyx error bodies look like {"errors":[{"code":"40010","title":"...","detail":"..."}]}
function parseTelnyxError(raw: string): { code: string | null; message: string | null } {
  try {
    const body: any = JSON.parse(raw);
    const first = Array.isArray(body?.errors) ? body.errors[0] : null;
    const code = first?.code !== undefined && first?.code !== null ? String(first.code) : null;
    const detail = first?.detail || first?.title || body?.message || null;
    return { code, message: detail ? String(detail).slice(0, 300) : null };
  } catch {
    return { code: null, message: raw ? raw.slice(0, 300) : null };
  }
}

// ── sms_deliveries: one row per outbound message ─────────────────────────
// Epoch-ms timestamps and TEXT/INTEGER columns, exactly like system_alert_state
// (migration 0007), so the same DDL and the same statements run on Postgres and on the
// SQLite fake in scripts/verify-sms-delivery.test.ts. The server issues this
// CREATE TABLE IF NOT EXISTS itself (migration 0008 does it properly).
let smsDeliveriesTableReady: Promise<boolean> | null = null;

function smsDeliveryDb(): any {
  const dbUrl = process.env.DATABASE_URL || "";
  return dbUrl ? neon(dbUrl) : null;
}

async function ensureSmsDeliveriesTable(sql: any): Promise<boolean> {
  if (!smsDeliveriesTableReady) {
    smsDeliveriesTableReady = (async () => {
      try {
        await sql`CREATE TABLE IF NOT EXISTS sms_deliveries (
          id TEXT PRIMARY KEY,
          telnyx_message_id TEXT UNIQUE,
          to_number TEXT,
          kind TEXT,
          parts INTEGER,
          status TEXT,
          error_code TEXT,
          created_at_ms BIGINT,
          updated_at_ms BIGINT
        )`;
        await sql`CREATE INDEX IF NOT EXISTS sms_deliveries_created_idx ON sms_deliveries (created_at_ms)`;
        await sql`CREATE INDEX IF NOT EXISTS sms_deliveries_status_idx ON sms_deliveries (status)`;
        return true;
      } catch (err) {
        console.warn("[SMS] delivery table unavailable:", String(err).slice(0, 120));
        smsDeliveriesTableReady = null; // retry on the next send
        return false;
      }
    })();
  }
  return smsDeliveriesTableReady;
}

// Returns false when there was no DB or the insert failed — the caller logs that,
// because "the row is missing" is the exact failure mode this feature exists to stop.
async function recordSmsDelivery(row: {
  messageId: string | null;
  toNumber: string;
  kind: SmsKind;
  parts: number;
  status: SmsDeliveryStatus;
  errorCode: string | null;
}): Promise<boolean> {
  const sql = smsDeliveryDb();
  if (!sql) return false;
  if (!(await ensureSmsDeliveriesTable(sql))) return false;
  const now = Date.now();
  try {
    await sql`INSERT INTO sms_deliveries
      (id, telnyx_message_id, to_number, kind, parts, status, error_code, created_at_ms, updated_at_ms)
      VALUES (${crypto.randomUUID()}, ${row.messageId}, ${row.toNumber}, ${row.kind}, ${row.parts}, ${row.status}, ${row.errorCode}, ${now}, ${now})`;
    return true;
  } catch (err) {
    console.warn("[SMS] could not record delivery:", String(err).slice(0, 120));
    return false;
  }
}

// Telnyx status word → the three states this table stores. message.sent means "the
// carrier has it"; message.finalized is the real delivery report.
function mapTelnyxDeliveryStatus(raw: string, eventType: string, errorCode: string | null): SmsDeliveryStatus {
  const s = String(raw || "").toLowerCase();
  if (s === "delivered" || s === "delivery_acknowledged" || s === "completed") return "delivered";
  if (s === "failed" || s === "delivery_failed" || s === "error" || s === "expired" || s === "cancelled") return "failed";
  if (errorCode) return "failed";
  if (eventType === "message.finalized" && s && s !== "sent" && s !== "queued" && s !== "sending") return "failed";
  return "queued";
}

// Update the row the send created. Never downgrades a delivered message, and a queued
// event cannot un-fail a message that already reported a carrier error.
async function applySmsDeliveryUpdate(
  messageId: string, status: SmsDeliveryStatus, errorCode: string | null, eventType: string,
): Promise<boolean> {
  const sql = smsDeliveryDb();
  if (!sql) return false;
  if (!(await ensureSmsDeliveriesTable(sql))) return false;
  const now = Date.now();
  try {
    await sql`UPDATE sms_deliveries
      SET status = ${status}, error_code = ${errorCode}, updated_at_ms = ${now}
      WHERE telnyx_message_id = ${messageId}
        AND status <> 'delivered'
        AND NOT (status = 'failed' AND ${status} = 'queued')`;
    console.log(`[SMS] ${eventType || "delivery"} for ${messageId}: ${status}${errorCode ? ` (${errorCode})` : ""}`);
    return true;
  } catch (err) {
    console.warn("[SMS] could not update delivery:", String(err).slice(0, 120));
    return false;
  }
}

// ── Owner alert when outbound SMS fails — by EMAIL ─────────────────────────
// SMS is the broken channel, so the alarm cannot ride on SMS. At most one email per
// hour, aggregated, deduplicated through system_alert_state (alert_key
// 'sms_delivery.failed') so a restart cannot re-spam the owner.
const SMS_FAILURE_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const SMS_FAILURE_ALERT_KEY = "sms_delivery.failed";
let smsFailureAlertFiredAt = 0;                              // in-memory fast path (per process)
let smsFailureAlertInFlight: Promise<void> | null = null;    // dedupe concurrent failures

// Plain English, no blame, and a concrete next step for the codes we actually hit.
function smsErrorExplanation(code: string | null): string {
  if (code === "40010") {
    return "The sending number is not 10DLC-registered, carriers are blocking it; register the brand/campaign in Telnyx.";
  }
  if (code === "40001") return "Telnyx did not accept the account credentials for this request.";
  if (code === "40300") return "The sending number is not allowed to send to that destination.";
  if (code === "40008") return "The destination number was rejected by the carrier.";
  return "";
}

// Generic system_alert_state helpers (migration 0007's table, reused here).
async function readAlertStateMs(key: string): Promise<number | null> {
  const sql = balanceStateDb();
  if (!sql) return null;
  if (!(await ensureAlertStateTable(sql))) return null;
  try {
    const rows = (await sql`SELECT last_fired_at_ms FROM system_alert_state WHERE alert_key = ${key} LIMIT 1`) as any[];
    const v = rows?.[0]?.last_fired_at_ms;
    return v === undefined || v === null ? 0 : Number(v);
  } catch {
    return null;
  }
}

async function writeAlertStateMs(key: string, firedAtMs: number, level: string, value: string): Promise<void> {
  const sql = balanceStateDb();
  if (!sql) return;
  if (!(await ensureAlertStateTable(sql))) return;
  try {
    await sql`INSERT INTO system_alert_state (alert_key, last_fired_at_ms, last_level, last_value)
      VALUES (${key}, ${firedAtMs}, ${level}, ${value})
      ON CONFLICT (alert_key) DO UPDATE SET
        last_fired_at_ms = ${firedAtMs}, last_level = ${level}, last_value = ${value}`;
  } catch (err) {
    console.warn("[SMS] could not persist alert state:", String(err).slice(0, 120));
  }
}

// Who to mail. SMS_FAILURE_ALERT_EMAIL wins (env-only routing, same rule as
// SUPPORT_ALERT_TO: no personal address in the source); otherwise the oldest
// organization's address, which is the owner's own org on this account.
async function smsAlertEmailRecipients(): Promise<string[]> {
  const explicit = (process.env.SMS_FAILURE_ALERT_EMAIL || "").trim();
  if (explicit) return [explicit];
  const sql = smsDeliveryDb();
  if (!sql) return [];
  try {
    const rows = (await sql`SELECT email FROM organizations
      WHERE email IS NOT NULL AND email <> ''
      ORDER BY created_at ASC LIMIT 1`) as any[];
    const email = rows?.[0]?.email;
    return typeof email === "string" && email.includes("@") ? [email] : [];
  } catch {
    return [];
  }
}

// Failures in the alert window, grouped by error code — the "how many" in the email.
async function aggregateSmsFailures(sinceMs: number): Promise<{ total: number; parts: number; codes: { code: string; count: number }[] }> {
  const empty = { total: 0, parts: 0, codes: [] as { code: string; count: number }[] };
  const sql = smsDeliveryDb();
  if (!sql) return empty;
  if (!(await ensureSmsDeliveriesTable(sql))) return empty;
  try {
    const rows = (await sql`SELECT error_code, COUNT(*) AS n, SUM(parts) AS parts FROM sms_deliveries
      WHERE status = 'failed' AND created_at_ms >= ${sinceMs}
      GROUP BY error_code
      ORDER BY COUNT(*) DESC`) as any[];
    const codes = (rows || []).map((r: any) => ({
      code: r?.error_code === undefined || r?.error_code === null ? "unknown" : String(r.error_code),
      count: Number(r?.n) || 0,
    }));
    const total = codes.reduce((a, c) => a + c.count, 0);
    const parts = (rows || []).reduce((a: number, r: any) => a + (Number(r?.parts) || 0), 0);
    return { total, parts, codes };
  } catch {
    return empty;
  }
}

function buildSmsFailureEmail(total: number, codes: { code: string; count: number }[], failure: { errorCode: string | null; errorMessage: string | null; toNumber: string; kind: SmsKind }): { subject: string; body: string } {
  const primary = codes[0]?.code || failure.errorCode || "unknown";
  const explanation = smsErrorExplanation(primary === "unknown" ? failure.errorCode : primary);
  const subject = `ReceptionAI: ${total} text message${total === 1 ? "" : "s"} did not send`;
  const lines: string[] = [
    `Hi,`,
    ``,
    `ReceptionAI tried to send ${total} text message${total === 1 ? "" : "s"} in the last hour and the carrier did not deliver ${total === 1 ? "it" : "them"}.`,
    ``,
    `Error code: ${primary}`,
  ];
  if (explanation) lines.push(explanation);
  else if (failure.errorMessage) lines.push(failure.errorMessage);
  lines.push(``, `Breakdown:`);
  for (const c of codes) {
    const exp = smsErrorExplanation(c.code);
    lines.push(`  - ${c.code}: ${c.count} message${c.count === 1 ? "" : "s"}${exp ? ` — ${exp}` : ""}`);
  }
  lines.push(
    ``,
    `Most recent: a "${failure.kind}" message to ${failure.toNumber || "a customer"}${failure.errorMessage ? ` (${failure.errorMessage})` : ""}.`,
    ``,
    `Nothing else is affected — calls, bookings, the calendar and your dashboard keep working. Messages will start going out on their own once the registration is approved.`,
    ``,
    `You will not get another email about this for an hour.`,
    ``,
    `— ReceptionAI`,
  );
  return { subject, body: lines.join("\n") };
}

// Never throws, never blocks a call flow for longer than one email.
async function maybeAlertSmsFailure(failure: { errorCode: string | null; errorMessage: string | null; toNumber: string; kind: SmsKind }): Promise<void> {
  if (smsFailureAlertInFlight) { await smsFailureAlertInFlight; return; }
  const run = (async () => {
    try {
      const now = Date.now();
      if (smsFailureAlertFiredAt && now - smsFailureAlertFiredAt < SMS_FAILURE_ALERT_COOLDOWN_MS) return;
      const persisted = await readAlertStateMs(SMS_FAILURE_ALERT_KEY);
      if (persisted && now - persisted < SMS_FAILURE_ALERT_COOLDOWN_MS) {
        smsFailureAlertFiredAt = persisted;
        return;
      }
      const agg = await aggregateSmsFailures(now - SMS_FAILURE_ALERT_COOLDOWN_MS);
      const codes = agg.codes.length ? agg.codes : [{ code: failure.errorCode || "unknown", count: 1 }];
      const total = Math.max(agg.total, codes.reduce((a, c) => a + c.count, 0), 1);
      const recipients = await smsAlertEmailRecipients();
      if (!recipients.length) {
        console.warn("[SMS] no owner email address — failure alert NOT sent (set SMS_FAILURE_ALERT_EMAIL)");
        return; // do not mark it fired: the next failure tries again
      }
      const { subject, body } = buildSmsFailureEmail(total, codes, failure);
      let sent = false;
      try {
        const { sendEmail } = await import("./src/lib/email");
        for (const to of recipients) sent = (await sendEmail(to, subject, body)) || sent;
      } catch (err) {
        console.warn("[SMS] failure alert email threw:", String(err).slice(0, 140));
      }
      if (!sent) {
        console.warn("[SMS] failure alert email was NOT delivered — check RESEND_API_KEY and the verified sender domain");
        return; // leave the window open so the next failure retries
      }
      smsFailureAlertFiredAt = now;
      await writeAlertStateMs(SMS_FAILURE_ALERT_KEY, now, "sms_delivery", String(total));
      console.log(`[SMS] failure alert emailed to ${recipients.join(", ")} (${total} failed, code ${codes[0]?.code || "unknown"})`);
    } catch (err) {
      console.warn("[SMS] failure alert skipped:", String(err).slice(0, 140));
    }
  })().finally(() => { smsFailureAlertInFlight = null; });
  smsFailureAlertInFlight = run;
  await run;
}

// Last 24h of outbound SMS for /api/health. Never throws: a broken read reports zeros
// and an error string, because health must always answer.
async function smsDeliverySnapshot(): Promise<{
  sent24h: number; delivered24h: number; failed24h: number;
  lastErrorCode: string | null; lastErrorAt: string | null;
}> {
  const out = { sent24h: 0, delivered24h: 0, failed24h: 0, lastErrorCode: null as string | null, lastErrorAt: null as string | null };
  try {
    const sql = smsDeliveryDb();
    if (!sql) return out;
    if (!(await ensureSmsDeliveriesTable(sql))) return out;
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const rows = (await sql`SELECT status, COUNT(*) AS n FROM sms_deliveries
      WHERE created_at_ms >= ${since} GROUP BY status`) as any[];
    for (const r of rows || []) {
      const n = Number(r?.n) || 0;
      const s = String(r?.status || "");
      out.sent24h += n;
      if (s === "delivered") out.delivered24h += n;
      else if (s === "failed") out.failed24h += n;
    }
    const last = (await sql`SELECT error_code, updated_at_ms FROM sms_deliveries
      WHERE status = 'failed' ORDER BY updated_at_ms DESC LIMIT 1`) as any[];
    const code = last?.[0]?.error_code;
    out.lastErrorCode = code === undefined || code === null ? null : String(code);
    const at = last?.[0]?.updated_at_ms;
    out.lastErrorAt = at === undefined || at === null ? null : new Date(Number(at)).toISOString();
  } catch (err) {
    console.warn("[SMS] health snapshot failed:", String(err).slice(0, 120));
  }
  return out;
}

// ── Notification sender: ONE shared toll-free line ──────────────────────────
// Owner decision 2026-11-03: texting is a paid upgrade and every notification leaves from
// ReceptionAI's single toll-free number, never from a business's own local line. A caller
// who replies to the 833 reaches us, not the customer — which is exactly why every
// owner-facing body below carries the caller's phone number so the owner can call back.
// Voice is untouched: a business's own number still rings, books and transfers calls.
const SHARED_SMS_SENDER_FALLBACK = "+18339261247";
function notificationSmsSender(): string {
  const configured = (process.env.TELNYX_SMS_SENDER || "").trim();
  return configured || SHARED_SMS_SENDER_FALLBACK;
}
// The per-org line plumbing is kept on purpose: a dedicated local number per business is a
// planned higher tier. Until it ships, smsSenderForOrg() answers with the shared sender, so
// this one function is the only place that has to change when that flips.
function smsSenderForOrg(_orgLine?: string | null): string {
  return notificationSmsSender();
}

async function sendSms(from: string, to: string, text: string, kind: SmsKind = "other"): Promise<SmsSendResult> {
  // Last line of defence: every outbound SMS leaves in the GSM-7 alphabet. See gsm7Safe()
  // — one emoji or curly quote anywhere would re-encode the whole message as UCS-2 and
  // roughly double its cost.
  const safeText = gsm7Safe(text);
  const parts = smsPartCount(safeText);
  const base: SmsSendResult = {
    ok: false, messageId: null, status: "failed", httpStatus: null,
    errorCode: null, errorMessage: null, parts, persisted: false,
  };
  let result: SmsSendResult = base;
  try {
    const res = await fetch(`${TELNYX}/messages`, {
      method: "POST", headers: th(),
      body: JSON.stringify({
        from,
        to,
        text: safeText,
        ...(TELNYX_CONNECTION_ID ? { messaging_profile_id: TELNYX_CONNECTION_ID } : {}),
      }),
    });
    const raw = await res.text().catch(() => "");
    if (res.ok) {
      let id: string | null = null;
      try { id = (JSON.parse(raw)?.data?.id as string) || null; } catch { id = null; }
      result = { ...base, ok: true, messageId: id, status: "queued", httpStatus: res.status };
      console.log(`[SMS] Accepted by Telnyx (${kind}, ${parts} part${parts === 1 ? "" : "s"}, id ${id || "unknown"}) to ${to}`);
    } else {
      const err = parseTelnyxError(raw);
      result = { ...base, httpStatus: res.status, errorCode: err.code, errorMessage: err.message };
      console.error(`[SMS] REJECTED by Telnyx HTTP ${res.status} (${kind}) to ${to}: code ${err.code || "unknown"} — ${err.message || raw.slice(0, 160)}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result = { ...base, errorMessage: msg.slice(0, 200) };
    console.error(`[SMS] Send failed (network, ${kind}) to ${to}:`, msg.slice(0, 160));
  }

  // Record it. A missing row is itself a failure worth a log line.
  result.persisted = await recordSmsDelivery({
    messageId: result.messageId, toNumber: to, kind, parts, status: result.status, errorCode: result.errorCode,
  });
  if (!result.persisted) {
    console.warn(`[SMS] delivery NOT recorded for ${kind} to ${to} (no database?) — outcome ${result.status}`);
  }

  // A failed send must never throw into a call flow, but it must never be silent either.
  if (!result.ok) {
    void maybeAlertSmsFailure({ errorCode: result.errorCode, errorMessage: result.errorMessage, toNumber: to, kind })
      .catch(() => {});
  }
  return result;
}

// ── Support request → owner SMS alert ─────────────────────────────────────
// Same-day priority support (Scale plan): text the owner's phone the moment a
// support request arrives via an interceptable intake path (web chat, etc.).
// DB-independent (Telnyx only) — still works while Neon is down.
// Owner support-alert destination - internal routing only, never expose publicly.
const SUPPORT_ALERT_TO = process.env.SUPPORT_ALERT_TO || "";
// Sender (platform line) for support-alert SMS.
const SUPPORT_ALERT_FROM = process.env.SUPPORT_ALERT_FROM || "";

function isSupportEscalation(message: string): boolean {
  const m = message.toLowerCase();
  return (
    /\b(human|representative|agent|humano|representante|agente)\b/.test(m) ||
    m.includes("real person") ||
    m.includes("persona real") ||
    m.includes("talk to a person") ||
    m.includes("talk to someone") ||
    m.includes("speak to a person") ||
    m.includes("speak to someone") ||
    m.includes("contact support") ||
    m.includes("customer support") ||
    m.includes("hablar con una persona") ||
    m.includes("hablar con alguien") ||
    m.includes("atencion al cliente") ||
    m.includes("atención al cliente")
  );
}

async function notifyOwnerOfSupportRequest(source: string, detail: string): Promise<void> {
  await sendSupportAlert(`🚨 ReceptionAI support request\nSource: ${source}\n${detail}`);
  // The text is blocked by the carrier today, so the same alert also goes out by email.
  // Address is env-only (SUPPORT_ALERT_EMAIL, falling back to SMS_FAILURE_ALERT_EMAIL) —
  // never hardcoded, exactly like SUPPORT_ALERT_TO.
  await emailPlatformAlert(
    `ReceptionAI: ${source}`,
    [`ReceptionAI support request`, ``, `Source: ${source}`, detail, ``, `— ReceptionAI`].join("\n"),
    "support_alert",
  );
}

// ── Web-chat callback request → owner SMS alert ───────────────────────────
// A visitor who explicitly asks to be contacted AND leaves a phone number or an
// email gets a REAL alert to the owner, on the same SUPPORT_ALERT_TO/FROM path as
// the priority-support alerts (#24). Without a reachable address nothing is sent:
// the chat reply only says the request was noted (see the chat guardrails), so the
// bot can never claim a message to the owner went out if nothing did.
const CALLBACK_ALERT_COOLDOWN_MS = 60_000;
const lastCallbackAlertAt = new Map<string, number>(); // contact → epoch ms (in-memory, single instance)

// Returns the phone/email to call back, or null when the message is not an
// explicit contact request with a reachable address. EN + ES intent words.
function detectCallbackContact(message: string): string | null {
  const intent = /\b(callback|call ?back|call me|contact me|get in touch|reach me|text me|email me|message me|ll[aá]mame|llamarme|escr[ií]beme|escribirme|escribir|que me llamen|que me contacten|contactarme|m[aá]ndame)\b/i;
  if (!intent.test(message)) return null;
  const email = message.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (email) return email[0];
  const phone = message.match(/\+?\d[\d\s().-]{5,}\d/);
  if (phone) {
    const digits = phone[0].replace(/\D/g, "");
    // Normalize punctuation so "(305) 555-7788" alerts as "305 555-7788".
    if (digits.length >= 7 && digits.length <= 15) return phone[0].replace(/[()]/g, "").replace(/\s+/g, " ").trim();
  }
  return null;
}

// Fire-and-forget: deduped per contact, never throws, never surfaces an error
// to the visitor. Missing env or a Telnyx failure only warn-logs.
async function alertOwnerOfCallbackRequest(contact: string, message: string): Promise<void> {
  try {
    if (!SUPPORT_ALERT_TO || !SUPPORT_ALERT_FROM) {
      console.warn("[Callback] SUPPORT_ALERT_TO/FROM not set — owner callback alert skipped");
      return;
    }
    const now = Date.now();
    const lastAt = lastCallbackAlertAt.get(contact) || 0;
    if (now - lastAt < CALLBACK_ALERT_COOLDOWN_MS) return;
    if (lastCallbackAlertAt.size > 500) lastCallbackAlertAt.clear(); // stay bounded
    lastCallbackAlertAt.set(contact, now);
    const snippet = message.replace(/\s+/g, " ").trim().slice(0, 100);
    await notifyOwnerOfSupportRequest("web chat callback request", `${contact} | "${snippet}"`);
  } catch (err) {
    console.warn("[Callback] owner alert failed:", String(err).slice(0, 120));
  }
}

// ── Telnyx prepaid balance watchdog ───────────────────────────────────────
// Telnyx is the ONE vendor that hard-stops. Voice, SMS and number rental all
// draw down a single prepaid balance; at $0 inbound calls fail and a paying
// customer's line goes dead with no warning. Every other vendor (Railway,
// Neon, Google) bills a card after the fact.
//
// This watchdog used to alert by TEXT ONLY, and every one of those texts was
// rejected by the carrier (error 40010/40002): the one alarm protecting live
// calls never reached anyone. Email is now the PRIMARY channel — it is the
// channel that works — sent through the same SUPPORT_ALERT_TO/FROM path
// (env-only, no address or number is ever hardcoded). The text is kept as an
// optional secondary, and only for a platform line whose business opted into
// texting (organizations.sms_enabled).
//
//   warn     below $50 → the "top up soon" step
//   urgent   below $20 → "calls stop at $0"
//   critical below $5  → calls are about to stop
//   empty    at or below $0 → calls have stopped
//
// WHEN it fires (owner rule, 2026-11-07 — the fix for 14 identical emails):
//   1. once on entering a level;
//   2. after that, silent for the same figure. A re-alert needs the balance to
//      have fallen at least $5 since the last alert AND 6h since that alert;
//   3. always once when crossing into a more severe level — critical/empty are
//      the "calls are about to stop / have stopped" moments — whatever the
//      cooldown says, but never twice for the same rounded amount;
//   4. a material rise (a top-up, or recovery above $50) clears the fired state,
//      so the next decline alerts once at its first threshold instead of
//      waiting out an old cooldown.
//
// The last alert — timestamp AND amount — lives in `system_alert_state`
// (migration 0007), so a redeploy or restart cannot re-spam the owner. If the DB
// is unreachable the in-memory mirror still suppresses repeats inside the 6h
// window: a database outage must not turn into a flood either. Nothing in here
// may throw — it runs beside call flows, webhooks and health checks, and a
// Telnyx API failure must never reach them.
const TELNYX_BALANCE_WARN_BELOW = 50;
const TELNYX_BALANCE_URGENT_BELOW = 20;
const TELNYX_BALANCE_CRITICAL_BELOW = 5;
const TELNYX_BALANCE_EMPTY_AT_OR_BELOW = 0;
const TELNYX_BALANCE_REALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // ≥6h between re-alerts
const TELNYX_BALANCE_REALERT_DROP = 5; // …and ≥$5 lower than the last alert
const TELNYX_BALANCE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // ≤1 Telnyx API call per hour
const TELNYX_BALANCE_TIMEOUT_MS = 5_000;

type BalanceLevel = "warn" | "urgent" | "critical" | "empty";
// Severity order. A crossing UP this ladder is the "calls stop soon / have
// stopped" moment and always alerts once, even inside the cooldown.
const BALANCE_LEVEL_RANK: Record<string, number> = { warn: 1, urgent: 2, critical: 3, empty: 4 };
// Owner decision 2026-11-21: a balance message must mean "calls are about to stop",
// not "you have hundreds of minutes left". He tops the account up himself and told us
// the warn-at-$50 email is noise he does not want. So only CRITICAL (<$5) and EMPTY
// (<=$0) email or text him; warn and urgent still colour the health panel but send
// nothing. At ~$0.09 a call, $5 is still about fifty calls of warning.
const TELNYX_BALANCE_ALERT_MIN_LEVEL: BalanceLevel = "critical";

function balanceLevelFor(balance: number): BalanceLevel | null {
  if (balance <= TELNYX_BALANCE_EMPTY_AT_OR_BELOW) return "empty";
  if (balance < TELNYX_BALANCE_CRITICAL_BELOW) return "critical";
  if (balance < TELNYX_BALANCE_URGENT_BELOW) return "urgent";
  if (balance < TELNYX_BALANCE_WARN_BELOW) return "warn";
  return null; // healthy — no alert level
}

type TelnyxBalanceSnapshot = {
  balance: number | null; // null = unknown (no key / API failure) — never alert on unknown
  currency: string;
  checkedAt: string;
  error?: string;
};

let telnyxBalanceCache: TelnyxBalanceSnapshot = { balance: null, currency: "USD", checkedAt: "" };
let telnyxBalanceLastAttemptAt = 0; // in-memory throttle for the opportunistic trigger
let telnyxBalanceInFlight: Promise<TelnyxBalanceSnapshot> | null = null; // dedupe concurrent triggers
// The newest alert the owner was actually told about. Mirrors the `system_alert_state`
// row so a DB outage cannot make the watchdog forget it already emailed him.
type BalanceAlertState = { firedAtMs: number; lastValue: string | null; level: string };
let telnyxBalanceLastAlert: BalanceAlertState | null = null;
let alertStateTableReady: Promise<boolean> | null = null;

// Owner alert on the same env-gated path as the support/callback alerts:
// silently skips (one log line) when SUPPORT_ALERT_TO/FROM are unset, and
// never throws.
async function sendSupportAlert(text: string): Promise<void> {
  try {
    if (!process.env.TELNYX_API_KEY) {
      console.warn("[Alert] TELNYX_API_KEY not set — owner alert skipped");
      return;
    }
    if (!SUPPORT_ALERT_TO || !SUPPORT_ALERT_FROM) {
      console.warn("[Alert] SUPPORT_ALERT_TO/FROM not set — owner alert skipped");
      return;
    }
    await sendSms(notificationSmsSender(), SUPPORT_ALERT_TO, text, "owner_alert");
  } catch (err) {
    console.warn("[Alert] owner alert failed:", String(err).slice(0, 120));
  }
}

// GET /v2/balance → {"data":{"balance":"17.68","available_credit":"17.68","currency":"USD"}}
// available_credit is what can still be spent, so that is what decides when
// calls stop; balance is only a fallback. Capped at 5s, never throws.
async function fetchTelnyxBalance(): Promise<TelnyxBalanceSnapshot> {
  const key = process.env.TELNYX_API_KEY || "";
  const checkedAt = new Date().toISOString();
  if (!key) return { balance: null, currency: "USD", checkedAt, error: "TELNYX_API_KEY not set" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TELNYX_BALANCE_TIMEOUT_MS);
  try {
    const res = await fetch(`${TELNYX}/balance`, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return { balance: null, currency: "USD", checkedAt, error: `HTTP ${res.status}` };
    const body: any = await res.json();
    const raw = body?.data?.available_credit ?? body?.data?.balance;
    const balance = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
    const currency = typeof body?.data?.currency === "string" ? body.data.currency : "USD";
    if (!Number.isFinite(balance)) return { balance: null, currency, checkedAt, error: "unparseable balance" };
    return { balance, currency, checkedAt };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { balance: null, currency: "USD", checkedAt, error: msg.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

function balanceStateDb(): any {
  const dbUrl = process.env.DATABASE_URL || "";
  return dbUrl ? neon(dbUrl) : null;
}

// CREATE TABLE IF NOT EXISTS once per process, so the watchdog works even
// before migration 0007 has been applied by hand.
async function ensureAlertStateTable(sql: any): Promise<boolean> {
  if (!alertStateTableReady) {
    alertStateTableReady = (async () => {
      try {
        await sql`CREATE TABLE IF NOT EXISTS system_alert_state (
          alert_key TEXT PRIMARY KEY,
          last_fired_at_ms BIGINT,
          last_level TEXT,
          last_value TEXT
        )`;
        return true;
      } catch (err) {
        console.warn("[BalanceWatch] alert state table unavailable:", String(err).slice(0, 120));
        alertStateTableReady = null; // retry on the next hourly check
        return false;
      }
    })();
  }
  return alertStateTableReady;
}

// The MOST RECENT balance alert across every level: the decision compares against the
// last thing the owner was actually told, not just the last alert at this one level.
// null = state unknown (no DB / DB down) → the caller falls back to the in-memory mirror.
async function readBalanceAlertState(): Promise<BalanceAlertState | null> {
  const sql = balanceStateDb();
  if (!sql) return null;
  if (!(await ensureAlertStateTable(sql))) return null;
  try {
    const rows = (await sql`SELECT alert_key, last_fired_at_ms, last_value FROM system_alert_state
      WHERE alert_key LIKE ${"telnyx_balance.%"} ORDER BY last_fired_at_ms DESC LIMIT 1`) as any[];
    const row = rows?.[0];
    if (!row) return { firedAtMs: 0, lastValue: null, level: "" }; // never fired at any level
    const firedAtMs = Number(row.last_fired_at_ms);
    return {
      firedAtMs: Number.isFinite(firedAtMs) ? firedAtMs : 0,
      lastValue: row.last_value === null || row.last_value === undefined ? null : String(row.last_value),
      level: String(row.alert_key || "").replace("telnyx_balance.", ""),
    };
  } catch {
    return null;
  }
}

type BalanceAlertDecision = { fire: boolean; reason: string; reset?: boolean };

// The decision, in one place, so the rule can be read (and tested) without the email code.
//   1. never alerted            → fire (entering a level)
//   2. same rounded amount      → silent, however long it has been (this was the flood)
//   3. balance rose materially  → clear the fired state, no alert (top-up / recovery)
//   4. more severe level        → fire immediately (calls are about to stop / have stopped)
//   5. fell ≥$5 and ≥6h         → fire
//   6. otherwise                → silent, with the reason
async function decideBalanceAlert(balance: number, level: BalanceLevel, now: number): Promise<BalanceAlertDecision> {
  const persisted = await readBalanceAlertState();
  // DB unreachable → keep using the in-memory mirror instead of failing open, so an
  // outage cannot turn into one identical email per check.
  const last = persisted ?? telnyxBalanceLastAlert;
  if (persisted && persisted.firedAtMs) telnyxBalanceLastAlert = persisted;
  if (!last || !last.firedAtMs) return { fire: true, reason: `first ${level} alert` };

  // A row dated in the future (a parked stopgap timestamp) reads as "just fired": it
  // cannot loop, and the 6h comparison stays a comparison instead of going negative.
  const elapsedMs = Math.max(0, now - Number(last.firedAtMs));
  const hours = Math.round(elapsedMs / (60 * 60 * 1000));
  const money = `$${balance.toFixed(2)}`;
  const lastValue = last.lastValue === null || last.lastValue === "" ? NaN : Number(last.lastValue);
  const since = Number.isFinite(lastValue) ? `$${lastValue.toFixed(2)}` : "an unknown amount";

  // Same figure → silent, whatever the level or the cooldown. 14 emails, all $14.19.
  if (Number.isFinite(lastValue) && Math.abs(lastValue - balance) < 0.005) {
    return { fire: false, reason: `same amount ${money}, ${hours}h since last alert` };
  }
  // A material rise is a top-up (or a recovery): forget the fired state so the NEXT
  // decline alerts once at its first threshold, not immediately and not never.
  if (Number.isFinite(lastValue) && balance - lastValue >= TELNYX_BALANCE_REALERT_DROP) {
    return { fire: false, reset: true, reason: `balance up to ${money} from ${since} — fired state cleared` };
  }
  // Crossing into a more severe level is the moment that matters: fire once, now.
  if ((BALANCE_LEVEL_RANK[level] || 0) > (BALANCE_LEVEL_RANK[last.level] || 0)) {
    return { fire: true, reason: `entered ${level} (was ${last.level || "none"}) at ${money}` };
  }
  const fell = Number.isFinite(lastValue) ? lastValue - balance : 0;
  if (fell <= 0) return { fire: false, reason: `${money} has not fallen below ${since}` };
  if (fell < TELNYX_BALANCE_REALERT_DROP) {
    return { fire: false, reason: `only $${fell.toFixed(2)} below ${since}, need $${TELNYX_BALANCE_REALERT_DROP}` };
  }
  if (elapsedMs < TELNYX_BALANCE_REALERT_COOLDOWN_MS) {
    return { fire: false, reason: `fell to ${money} from ${since} but only ${hours}h since last alert, need 6h` };
  }
  return { fire: true, reason: `fell to ${money} from ${since}, ${hours}h since last alert` };
}

async function writeBalanceAlertFiredAt(level: string, value: number, firedAtMs: number): Promise<void> {
  const sql = balanceStateDb();
  if (!sql) return;
  if (!(await ensureAlertStateTable(sql))) return;
  const key = "telnyx_balance." + level;
  const money = value.toFixed(2);
  try {
    await sql`INSERT INTO system_alert_state (alert_key, last_fired_at_ms, last_level, last_value)
      VALUES (${key}, ${firedAtMs}, ${level}, ${money})
      ON CONFLICT (alert_key) DO UPDATE SET
        last_fired_at_ms = ${firedAtMs}, last_level = ${level}, last_value = ${money}`;
  } catch (err) {
    console.warn("[BalanceWatch] could not persist alert state:", String(err).slice(0, 120));
  }
}

// Balance healthy (or materially recovered) → forget the fired state so the NEXT
// decline alerts immediately instead of waiting out the old cooldown.
async function clearBalanceAlertState(): Promise<void> {
  const sql = balanceStateDb();
  if (!sql) return;
  if (!(await ensureAlertStateTable(sql))) return;
  try {
    await sql`DELETE FROM system_alert_state WHERE alert_key LIKE ${"telnyx_balance.%"}`;
  } catch {
    /* not worth a log line every healthy hour */
  }
}

// One block of copy per level. Email leads (it is the channel that works); the text is a
// secondary that only leaves for a platform line with texting switched on, and every body
// stays inside GSM-7 so it cannot quietly become a multi-part (UCS-2) message.
const BALANCE_ALERT_COPY: Record<BalanceLevel, (money: string) => { subject: string; email: string; sms: string }> = {
  warn: (money) => ({
    subject: `ReceptionAI: Telnyx balance low ${money} - top up soon`,
    email: `Telnyx available credit is ${money}. Calls stop at $0.`,
    sms: `ReceptionAI: Telnyx balance low ${money} - top up soon; calls stop at $0. portal.telnyx.com > Billing.`,
  }),
  urgent: (money) => ({
    subject: `ReceptionAI: Telnyx balance CRITICAL ${money} - calls stop at $0`,
    email: `Telnyx available credit is ${money}. Inbound calls STOP when it reaches $0.`,
    sms: `ReceptionAI: TELNYX BALANCE CRITICAL ${money} - inbound calls STOP at $0. Top up: portal.telnyx.com > Billing > Add credit.`,
  }),
  critical: (money) => ({
    subject: `ReceptionAI: Telnyx balance ALMOST EMPTY ${money} - calls stop at $0`,
    email: `Telnyx available credit is ${money}. Inbound calls stop at $0 — add credit now.`,
    sms: `ReceptionAI: Telnyx balance ALMOST EMPTY ${money} - calls stop at $0. Top up: portal.telnyx.com > Billing > Add credit.`,
  }),
  empty: (money) => ({
    subject: `ReceptionAI: Telnyx balance EMPTY ${money} - calls have stopped`,
    email: `Telnyx available credit is ${money}. Inbound calls are FAILING until credit is added.`,
    sms: `ReceptionAI: Telnyx balance EMPTY ${money} - inbound calls STOPPED. Top up: portal.telnyx.com > Billing > Add credit.`,
  }),
};

// The watchdog itself. Throttled to one Telnyx call per hour per process, so it
// is safe to call on every inbound request. Returns the (possibly cached)
// snapshot and never throws.
async function checkTelnyxBalance(trigger: string): Promise<TelnyxBalanceSnapshot> {
  // Concurrent triggers share one check, so /api/health never reports an empty
  // snapshot just because the request hook started the check a millisecond ago.
  if (telnyxBalanceInFlight) return telnyxBalanceInFlight;
  const run = runBalanceCheck(trigger).finally(() => { telnyxBalanceInFlight = null; });
  telnyxBalanceInFlight = run;
  return run;
}

async function runBalanceCheck(trigger: string): Promise<TelnyxBalanceSnapshot> {
  try {
    const now = Date.now();
    if (telnyxBalanceLastAttemptAt && now - telnyxBalanceLastAttemptAt < TELNYX_BALANCE_CHECK_INTERVAL_MS) {
      return telnyxBalanceCache;
    }
    telnyxBalanceLastAttemptAt = now;

    const snap = await fetchTelnyxBalance();
    telnyxBalanceCache = snap;

    if (snap.balance === null) {
      console.warn(`[BalanceWatch] balance unknown (${snap.error || "no data"}) — no alert sent`);
      return snap;
    }

    const money = `$${snap.balance.toFixed(2)}`;
    const level = balanceLevelFor(snap.balance);
    if (!level) {
      telnyxBalanceLastAlert = null;
      await clearBalanceAlertState();
      console.log(`[BalanceWatch] Telnyx balance ${money} ${snap.currency} — ok`);
      return snap;
    }

    // Below the owner's alert floor: visible on the panel, never a message.
    if ((BALANCE_LEVEL_RANK[level] || 0) < (BALANCE_LEVEL_RANK[TELNYX_BALANCE_ALERT_MIN_LEVEL] || 0)) {
      console.log(`[BalanceWatch] Telnyx balance ${money} ${snap.currency} — ${level}, below the alert floor (no message sent)`);
      return snap;
    }

    const decision = await decideBalanceAlert(snap.balance, level, now);
    if (decision.reset) {
      telnyxBalanceLastAlert = null;
      await clearBalanceAlertState();
    }
    if (!decision.fire) {
      console.log(`[BalanceWatch] ${level} alert suppressed: ${decision.reason}`);
      return snap;
    }

    const copy = BALANCE_ALERT_COPY[level](money);
    const emailBody = [
      copy.email,
      ``,
      `Top up: portal.telnyx.com > Billing > Add credit.`,
      ``,
      `Level: ${level} · checked ${snap.checkedAt} · trigger: ${trigger} · currency: ${snap.currency}`,
      ``,
      `- ReceptionAI balance watchdog`,
    ].join("\n");

    const alertRes = await deliverPlatformAlert({
      subject: copy.subject,
      emailBody,
      kind: "balance_alert",
      smsText: copy.sms,
      smsKind: "owner_alert",
    });
    telnyxBalanceLastAlert = { firedAtMs: now, lastValue: snap.balance.toFixed(2), level };
    await writeBalanceAlertFiredAt(level, snap.balance, now);
    console.log(
      `[BalanceWatch] ${level} alert for ${money} (${decision.reason}; trigger: ${trigger}): ` +
      `email ${alertRes.emailed ? "sent" : "NOT sent"}` +
      `${alertRes.smsAttempted ? `, text ${alertRes.smsOk ? "accepted" : "failed"}` : ", texting off"}`,
    );
    return snap;
  } catch (err) {
    console.warn("[BalanceWatch] check failed (ignored):", String(err).slice(0, 140));
    return telnyxBalanceCache;
  }
}

// ── GSM-7 safety net for every outbound SMS ─────────────────────────────
// ONE character outside the GSM 03.38 default alphabet — an emoji, a curly quote, an em
// dash, an accented á — re-encodes the WHOLE message as UCS-2, dropping capacity from 153
// characters per part to 67 and roughly doubling what Telnyx + the carrier bill. Every
// text we send now passes through gsm7Safe() (see sendSms), so a future copy edit that
// adds a smart quote cannot quietly double the cost of the message.
// Note which Spanish characters are ALREADY GSM-7 and must be left alone: ñ Ñ ¿ ¡ é à ü
// ä ö Ç É Ä Ö Ü. Only á í ó ú (and typographic punctuation) have to be folded.
const GSM7_BASIC = new Set<string>([
  "@", "£", "$", "¥", "è", "é", "ù", "ì", "ò", "Ç", "\n", "Ø", "ø", "\r", "Å", "å",
  "Δ", "_", "Φ", "Γ", "Λ", "Ω", "Π", "Ψ", "Σ", "Θ", "Ξ", "\u001B", "Æ", "æ", "ß", "É",
  " ", "!", "\"", "#", "¤", "%", "&", "'", "(", ")", "*", "+", ",", "-", ".", "/",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", ":", ";", "<", "=", ">", "?",
  "¡", "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O",
  "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "Ä", "Ö", "Ñ", "Ü", "§",
  "¿", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o",
  "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "ä", "ö", "ñ", "ü", "à",
]);
const GSM7_EXTENSION = new Set<string>(["\f", "^", "{", "}", "\\", "[", "]", "~", "|", "€"]);
const GSM7_FOLD: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201A": "'", "\u201B": "'",
  "\u201C": "\"", "\u201D": "\"", "\u201E": "\"",
  "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
  "\u2026": "...", "\u2022": "-", "\u00B7": "-", "\u00A0": " ",
  "\u2192": ">", "\u2190": "<", "\u00AB": "\"", "\u00BB": "\"",
  "\u2028": "\n", "\u2029": "\n",
};
function gsm7Safe(input: string): string {
  let out = "";
  for (const ch of input || "") {
    if (GSM7_BASIC.has(ch) || GSM7_EXTENSION.has(ch)) { out += ch; continue; }
    const fold = GSM7_FOLD[ch];
    if (fold !== undefined) { out += fold; continue; }
    // Accented Latin letters (á í ó ú …) fold to their base letter via NFD. Characters
    // already in GSM-7 (ñ é à ü ¿ ¡) never reach this branch, so they are preserved.
    const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (base && base !== ch && [...base].every((c) => GSM7_BASIC.has(c) || GSM7_EXTENSION.has(c))) { out += base; continue; }
    // Anything left (emoji, arrows, box drawing) is dropped rather than doubling the bill.
  }
  return out.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").trim();
}

// Parts the carrier will bill for a message that has ALREADY been through gsm7Safe().
// Mirrors scripts/sms-segments.ts (the audit script) using the alphabet tables above:
// 160 septets in a single part, 153 per part once the message is concatenated.
function smsPartCount(text: string): number {
  const body = text || "";
  let septets = 0;
  for (const ch of body) {
    if (GSM7_EXTENSION.has(ch)) { septets += 2; continue; }
    if (GSM7_BASIC.has(ch)) { septets += 1; continue; }
    // Not GSM-7 at all (cannot happen after gsm7Safe) → UCS-2: 70 / 67 per part.
    return body.length <= 70 ? 1 : Math.ceil(body.length / 67);
  }
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}
// Cut to `max` characters on a word boundary with an ellipsis; ASCII in, ASCII out, so
// truncation itself can never flip a GSM-7 message to UCS-2.
function truncateWords(text: string, max: number): string {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const budget = Math.max(0, max - 3);
  let cut = clean.slice(0, budget);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > budget * 0.5) cut = cut.slice(0, lastSpace);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut.replace(/[\s,;:.!?-]+$/, "") + "...";
}
// Appointment line for the summary: "Tue Nov 3, 2:00 PM". Local business time — no
// timezone suffix, because the slot times are already the org's own wall clock.
function formatSummaryAppt(dateStr: string | undefined, timeStr: string | undefined, es: boolean): string {
  if (!dateStr || !timeStr) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return `${dateStr} ${timeStr}`.trim();
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (isNaN(d.getTime())) return `${dateStr} ${timeStr}`.trim();
  const days = es ? ["dom", "lun", "mar", "mie", "jue", "vie", "sab"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = es
    ? ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"]
    : ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${timeStr}`;
}
// ── Build SMS summary from call state ───────────────────────────────────
// The owner's morning read AND the single biggest variable cost in the product.
// Budget: <= 306 characters and <= 2 GSM-7 parts for a booking call whose AI transcript
// is at its cap — scripts/sms-summary-parts.test.ts proves it against this very function.
// Kept: who called, the outcome, when the appointment is, a capped transcript, a short link.
// Cut: the emoji header, the DTMF debug line, the em-dash separator, the CT timestamp and
// the long dashboard URL — each of them either forced UCS-2 or spent a part on detail the
// dashboard already shows.
const SUMMARY_TRANSCRIPT_MAX = 120;
function buildCallSummary(cs: CallState, transcript?: string): string {
  const es = cs.language === "es";
  const duration = Math.round((Date.now() - cs.startTime.getTime()) / 1000);
  const mins = Math.floor(duration / 60);
  const secs = duration % 60;
  const durationStr = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  const callerLabel = cs.callerFirstName ? `${cs.callerFirstName} (${cs.callerNumber})` : cs.callerNumber;
  const outcome = cs.appointmentBooked
    ? (es ? "Cita agendada" : "Appointment booked")
    : cs.requestedCallback
      ? (es ? "Pidio devolucion de llamada" : "Requested owner callback")
      : cs.appointmentIntent
        ? (es ? "Interes en cita" : "Appointment interest")
        : (es ? "Consulta general" : "General inquiry");
  const appt = cs.appointmentBooked
    ? formatSummaryAppt(cs.bookedSlot?.date || cs.rescheduleNewDate, cs.bookedSlot?.time || cs.rescheduleNewTime, es)
    : "";
  const notes = transcript ? truncateWords(transcript, SUMMARY_TRANSCRIPT_MAX) : "";

  return gsm7Safe([
    es ? "ReceptionAI: resumen de llamada" : "ReceptionAI: call summary",
    `${es ? "De" : "From"}: ${callerLabel}`,
    `${es ? "Resultado" : "Outcome"}: ${outcome}`,
    appt ? `${es ? "Cita" : "Appt"}: ${appt}` : null,
    `${es ? "Duracion" : "Duration"}: ${durationStr}`,
    notes ? `${es ? "Notas" : "Notes"}: ${notes}` : null,
    "receptionai.store",
  ].filter(Boolean).join("\n"));
}
// ── JSON response helper ───────────────────────────────────────────────
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
// ── Auth helper for dashboard API routes ────────────────────────────────
async function requireOrgAuth(
  req: Request
): Promise<{ organizationId: string; userId: string; role: string } | Response> {
  const authHeader = req.headers.get("Authorization") || "";
  const t = authHeader.replace("Bearer ", "");
  if (!t) return json({ error: "Authentication required" }, 401);
  const { jwtVerify } = await import("jose");
  const secKey = process.env.JWT_SECRET!;
  let payload: any;
  try {
    const r = await jwtVerify(t, new TextEncoder().encode(secKey));
    payload = r.payload;
  } catch {
    return json({ error: "Invalid token" }, 401);
  }
  const organizationId = payload.organizationId as string;
  if (!organizationId) return json({ error: "No organization" }, 400);
  return {
    organizationId,
    userId: (payload.userId as string) || "",
    role: (payload.role as string) || "agent",
  };
}

// ── Customer support tickets (owner request 2026-11-19) ─────────────────────
// A customer reports a problem from the dashboard; the team reads it at SUPPORT_INBOX with
// enough of this org's own history attached to act without asking them anything else.
// Nothing here promises a response time — we have not measured one.
const SUPPORT_INBOX = (process.env.SUPPORT_INBOX || "receptionai-0d8b54db@ctomail.io").trim();
const SUPPORT_CATEGORIES = ["calls", "booking", "billing", "login", "other"];
const SUPPORT_SEVERITIES = ["blocking", "normal", "question"];

let supportTicketsSchemaReady = false;
async function ensureSupportTicketsSchema(sql: any): Promise<boolean> {
  if (supportTicketsSchemaReady) return true;
  try {
    await sql`CREATE TABLE IF NOT EXISTS support_tickets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      opened_by_user_id uuid NULL,
      opened_by_email text NULL,
      category text NOT NULL DEFAULT 'other',
      severity text NOT NULL DEFAULT 'normal',
      subject text NOT NULL,
      message text NOT NULL,
      context jsonb NOT NULL DEFAULT '{}'::jsonb,
      status text NOT NULL DEFAULT 'open',
      resolution text NULL,
      resolved_at timestamptz NULL,
      team_reply text NULL,
      replied_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    )`;
    await sql`CREATE INDEX IF NOT EXISTS support_tickets_org_created_idx
      ON support_tickets (organization_id, created_at DESC)`;
    // Migration 0015 adds the four resolution columns. A table created before it needs them
    // here too, so a deploy works before the file is applied by hand. Each ALTER is guarded on
    // its own: "the column is already there" must not fail the whole schema check.
    // A thunk, not a promise: a driver that throws synchronously (SQLite has no
    // ADD COLUMN IF NOT EXISTS) must be caught here too, not escape the schema check.
    const addColumn = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch {
        /* the column already exists */
      }
    };
    await addColumn(() => sql`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolution text NULL`);
    await addColumn(() => sql`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolved_at timestamptz NULL`);
    await addColumn(() => sql`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS team_reply text NULL`);
    await addColumn(() => sql`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS replied_at timestamptz NULL`);
    supportTicketsSchemaReady = true;
    return true;
  } catch (err) {
    console.warn("[Support] schema ensure failed:", String(err).slice(0, 140));
    return false;
  }
}

// The snapshot that makes a ticket actionable. Every read is guarded on its own: one missing
// table (transfer_events is newer than this code path) must never lose the customer's report.
async function buildSupportTicketContext(
  sql: any,
  opts: { organizationId: string; userId: string; page: string; userAgent: string },
): Promise<Record<string, any>> {
  const context: Record<string, any> = {
    server_time_utc: new Date().toISOString(),
    commit: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || null,
    page: opts.page || null,
    user_agent: (opts.userAgent || "").slice(0, 300) || null,
    organization: null,
    opened_by: null,
    recent_conversations: [],
    recent_reminder_calls: [],
    recent_transfers: [],
  };
  try {
    const rows = await sql`
      SELECT o.id, o.name, o.timezone, o.phone, o.transfer_number, o.sms_enabled,
             p.display_name AS plan_name
      FROM organizations o
      LEFT JOIN subscriptions s ON s.organization_id = o.id
      LEFT JOIN subscription_plans p ON p.id = s.plan_id
      WHERE o.id = ${opts.organizationId}
      ORDER BY s.created_at DESC
      LIMIT 1`;
    const o = rows[0] as any;
    if (o) {
      context.organization = {
        id: o.id,
        name: o.name,
        plan: o.plan_name || null,
        timezone: o.timezone || null,
        phone: o.phone || null,
        transfer_number: o.transfer_number || null,
        sms_enabled: o.sms_enabled === true,
      };
    }
  } catch (err) {
    console.warn("[Support] org snapshot failed:", String(err).slice(0, 120));
  }
  if (opts.userId) {
    try {
      const rows = await sql`
        SELECT id, email, role FROM users
        WHERE id = ${opts.userId} AND organization_id = ${opts.organizationId}
        LIMIT 1`;
      const u = rows[0] as any;
      if (u) context.opened_by = { id: u.id, email: u.email || null, role: u.role || null };
    } catch (err) {
      console.warn("[Support] user snapshot failed:", String(err).slice(0, 120));
    }
  }
  try {
    const rows = await sql`
      SELECT id, direction, started_at, ended_at, status, is_demo, escalated_to_human, metadata
      FROM conversations
      WHERE organization_id = ${opts.organizationId}
      ORDER BY started_at DESC
      LIMIT 5`;
    context.recent_conversations = (rows as any[]).map((r: any) => ({
      id: r.id,
      direction: r.direction || null,
      started_at: r.started_at ? new Date(r.started_at).toISOString() : null,
      ended_at: r.ended_at ? new Date(r.ended_at).toISOString() : null,
      status: r.status || null,
      is_demo: r.is_demo === true,
      transferred: r.status === "transferred" || r.metadata?.transferred === true,
      requested_callback: r.metadata?.requestedCallback === true,
      escalated_to_human: r.escalated_to_human === true,
    }));
  } catch (err) {
    console.warn("[Support] conversation snapshot failed:", String(err).slice(0, 120));
  }
  try {
    const rows = await sql`
      SELECT id, scheduled_at, sent_at, status, result, error_message
      FROM appointment_reminders
      WHERE organization_id = ${opts.organizationId} AND channel = 'voice'
      ORDER BY scheduled_at DESC
      LIMIT 5`;
    context.recent_reminder_calls = (rows as any[]).map((r: any) => ({
      id: r.id,
      scheduled_at: r.scheduled_at ? new Date(r.scheduled_at).toISOString() : null,
      sent_at: r.sent_at ? new Date(r.sent_at).toISOString() : null,
      status: r.status || null,
      result: r.result || null,
      error_message: r.error_message ? String(r.error_message).slice(0, 200) : null,
    }));
  } catch (err) {
    console.warn("[Support] reminder snapshot failed:", String(err).slice(0, 120));
  }
  try {
    const rows = await sql`
      SELECT created_at, outcome, caller_number, target_number, source
      FROM transfer_events
      WHERE organization_id = ${opts.organizationId}
      ORDER BY created_at DESC
      LIMIT 5`;
    context.recent_transfers = (rows as any[]).map((r: any) => ({
      created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
      outcome: r.outcome || null,
      caller_number: r.caller_number || null,
      target_number: r.target_number || null,
      source: r.source || null,
    }));
  } catch {
    // transfer_events does not exist until migration 0013 is applied (and this branch ships
    // before it). An absent table means "no transfers recorded", not a failed ticket.
    context.recent_transfers = [];
  }
  return context;
}

// The team email has to be readable on a phone at 2am: plain text, one fact per line.
function renderSupportTicketContext(ctx: Record<string, any>): string {
  const lines: string[] = [];
  const org = ctx.organization || {};
  lines.push("Organization: " + (org.name || "(unknown)") + (org.id ? " (" + org.id + ")" : ""));
  lines.push("Plan: " + (org.plan || "(none on record)"));
  lines.push("Timezone: " + (org.timezone || "(unknown)"));
  lines.push("Business phone: " + (org.phone || "(not set)"));
  lines.push("Transfer number: " + (org.transfer_number || "(falls back to the business phone)"));
  lines.push("Texting enabled: " + (org.sms_enabled ? "yes" : "no"));
  const u = ctx.opened_by || {};
  lines.push("Opened by: " + (u.email || "(unknown user)") + (u.id ? " (" + u.id + ")" : ""));
  lines.push("Page: " + (ctx.page || "(not sent)"));
  lines.push("Browser: " + (ctx.user_agent || "(not sent)"));
  lines.push("Server time: " + ctx.server_time_utc + (ctx.commit ? " · commit " + ctx.commit : ""));

  lines.push("");
  lines.push("Last 5 conversations:");
  if (!ctx.recent_conversations?.length) lines.push("  (none recorded)");
  for (const c of ctx.recent_conversations || []) {
    const bits = [
      c.started_at || "(no start)",
      c.direction || "?",
      c.status || "?",
      c.is_demo ? "DEMO call" : null,
      c.transferred ? "transferred to owner" : null,
      c.requested_callback ? "callback requested" : null,
      c.ended_at ? "ended " + c.ended_at : "never ended",
    ].filter(Boolean);
    lines.push("  - " + bits.join(" · ") + " · " + c.id);
  }

  lines.push("");
  lines.push("Last 5 reminder calls (voice):");
  if (!ctx.recent_reminder_calls?.length) lines.push("  (none queued)");
  for (const r of ctx.recent_reminder_calls || []) {
    const bits = [
      "scheduled " + (r.scheduled_at || "?"),
      "status " + (r.status || "?"),
      "result " + (r.result || "none"),
      r.sent_at ? "sent " + r.sent_at : "not sent",
      r.error_message ? "error: " + r.error_message : null,
    ].filter(Boolean);
    lines.push("  - " + bits.join(" · ") + " · " + r.id);
  }

  lines.push("");
  lines.push("Last 5 transfers:");
  if (!ctx.recent_transfers?.length) lines.push("  (none recorded)");
  for (const t of ctx.recent_transfers || []) {
    lines.push(
      "  - " + (t.created_at || "?") + " · " + (t.outcome || "?") +
      " · caller " + (t.caller_number || "?") + " → " + (t.target_number || "?") +
      " · " + (t.source || "?"),
    );
  }
  return lines.join("\n");
}

// ── Token encryption at rest (AES-256-GCM; key derived from APP_ENC_KEY) ─
function getEncKey(): Buffer | null {
  const key = process.env.APP_ENC_KEY || "";
  if (!key) return null;
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(key);
  return Buffer.from(hasher.digest("hex"), "hex");
}
async function encryptToken(plain: string): Promise<string | null> {
  if (!plain) return null;
  const key = getEncKey();
  if (!key) return `plain:${plain}`;
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}
async function decryptToken(stored: string | null): Promise<string | null> {
  if (!stored) return null;
  if (stored.startsWith("plain:")) return stored.slice(6);
  if (!stored.startsWith("v1:")) return stored; // legacy plaintext
  const key = getEncKey();
  if (!key) return null;
  const parts = stored.split(":");
  if (parts.length !== 4) return null;
  try {
    const { createDecipheriv } = await import("node:crypto");
    const [, ivB64, tagB64, dataB64] = parts;
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]);
    return dec.toString("utf8");
  } catch {
    return null;
  }
}

// ── Google OAuth + Calendar (plain REST via fetch — no extra deps) ──────
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
function googleEnv() {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    redirectUri: process.env.GOOGLE_REDIRECT_URI || "",
  };
}
function googleConfigured(): boolean {
  const e = googleEnv();
  return !!(e.clientId && e.clientSecret && e.redirectUri);
}
async function exchangeGoogleCode(code: string): Promise<any | null> {
  const e = googleEnv();
  if (!e.clientId || !e.clientSecret || !e.redirectUri) return null;
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: e.clientId, client_secret: e.clientSecret,
      redirect_uri: e.redirectUri, grant_type: "authorization_code",
    }),
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}
async function refreshGoogleToken(refreshToken: string): Promise<string | null> {
  const e = googleEnv();
  if (!e.clientId || !e.clientSecret || !refreshToken) return null;
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refreshToken, client_id: e.clientId, client_secret: e.clientSecret,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.access_token || null;
}
async function getGoogleUserEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.email || null;
  } catch {
    return null;
  }
}
async function createGoogleCalendarEvent(accessToken: string, calendarId: string, event: any): Promise<string | null> {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.id || null;
}
async function patchGoogleCalendarEvent(accessToken: string, calendarId: string, eventId: string, event: any): Promise<boolean> {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
  return res.ok;
}
async function deleteGoogleCalendarEvent(accessToken: string, calendarId: string, eventId: string): Promise<boolean> {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.ok || res.status === 404 || res.status === 410;
}

// ── Calendar sync helpers ───────────────────────────────────────────────
async function getGoogleConnection(orgId: string): Promise<any | null> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return null;
  try {
    const sql = neon(dbUrl);
    const rows = await sql`
      SELECT * FROM calendar_integrations
      WHERE organization_id = ${orgId} AND provider = 'google' AND sync_enabled = true
      ORDER BY created_at DESC LIMIT 1
    `;
    return rows[0] || null;
  } catch (e) {
    console.error("[Calendar] connection lookup failed", String(e).slice(0, 120));
    return null;
  }
}
async function logCalendarSync(orgId: string, appointmentId: string | null, action: string, status: string, detail?: string | null): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  try {
    const sql = neon(dbUrl);
    await sql`
      INSERT INTO calendar_sync_log (id, organization_id, appointment_id, provider, action, status, detail, created_at)
      VALUES (gen_random_uuid(), ${orgId}, ${appointmentId || null}, 'google', ${action}, ${status}, ${detail || null}, NOW())
    `;
  } catch (e) {
    console.error("[Calendar] sync log failed", String(e).slice(0, 120));
  }
}
// Sync an appointment to the org's connected Google Calendar.
async function syncAppointmentToGoogle(apptId: string): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  let sql: any;
  try { sql = neon(dbUrl); } catch { return; }
  let orgId = "";
  try {
    const apptRows = await sql`
      SELECT a.id, a.organization_id, a.title, a.start_time, a.end_time, a.status,
             a.service_type, a.external_calendar_event_id, a.notes,
             c.first_name, c.last_name, c.phone, c.email
      FROM appointments a
      LEFT JOIN contacts c ON a.contact_id = c.id
      WHERE a.id = ${apptId} LIMIT 1
    `;
    const appt = apptRows[0];
    if (!appt) return;
    orgId = appt.organization_id;
    const conn = await getGoogleConnection(orgId);
    if (!conn) return;
    if (!googleConfigured()) {
      await logCalendarSync(orgId, apptId, "create", "skipped", "Google OAuth not configured");
      return;
    }
    const refresh = await decryptToken(conn.refresh_token_encrypted);
    if (!refresh) {
      await logCalendarSync(orgId, apptId, "create", "failed", "No refresh token");
      return;
    }
    const accessToken = await refreshGoogleToken(refresh);
    if (!accessToken) {
      await logCalendarSync(orgId, apptId, "create", "failed", "Token refresh failed");
      return;
    }
    const calendarId = conn.calendar_id || "primary";
    // Cancelled → delete remote event
    if (appt.status === "cancelled") {
      if (appt.external_calendar_event_id) {
        const ok = await deleteGoogleCalendarEvent(accessToken, calendarId, appt.external_calendar_event_id);
        await logCalendarSync(orgId, apptId, "delete", ok ? "success" : "failed");
      }
      return;
    }
    const customerName = [appt.first_name, appt.last_name].filter(Boolean).join(" ").trim();
    const event: any = {
      summary: appt.title || appt.service_type || "Appointment",
      description: appt.notes || appt.service_type || "",
      start: { dateTime: new Date(appt.start_time).toISOString(), timeZone: "America/Chicago" },
      end: { dateTime: new Date(appt.end_time).toISOString(), timeZone: "America/Chicago" },
    };
    if (customerName && appt.email) {
      event.attendees = [{ displayName: customerName, email: appt.email, responseStatus: "accepted" }];
    }
    if (appt.external_calendar_event_id) {
      const ok = await patchGoogleCalendarEvent(accessToken, calendarId, appt.external_calendar_event_id, event);
      await logCalendarSync(orgId, apptId, "update", ok ? "success" : "failed");
    } else {
      const eventId = await createGoogleCalendarEvent(accessToken, calendarId, event);
      if (eventId) {
        await sql`UPDATE appointments SET external_calendar_event_id = ${eventId}, updated_at = NOW() WHERE id = ${apptId}`;
        await logCalendarSync(orgId, apptId, "create", "success", eventId);
      } else {
        await logCalendarSync(orgId, apptId, "create", "failed");
      }
    }
  } catch (e) {
    console.error("[Calendar] sync failed", String(e).slice(0, 200));
    if (orgId) await logCalendarSync(orgId, apptId, "create", "error", String(e).slice(0, 200));
  }
}
// ── Automated reminder CALL (voice) — owner request 2026-11-17 ──────────────
// The reminder channel that needs no carrier approval. A caller who books by phone leaves no
// email address, so until now that customer got no reminder at all (the row fell back to
// 'sms', and texting is off). The same in-process timer that sends the email reminders now
// also dials a short call 24 hours before the appointment.
//
// Everything one call needs lives in reminderCallStates, keyed by the OUTBOUND call id — the
// same way pendingCallbacks and transferStates already route outbound legs. The webhook only
// looks the id up; it never queries for a reminder mid-call.
type ReminderCallState = {
  reminderId: string;
  appointmentId: string;
  organizationId: string;
  phone: string;           // the customer we dialled
  businessNumber: string;  // the business line the call comes from
  businessName: string;
  customerName: string;
  service: string;
  timeText: string;        // "9:00 AM" — the appointment time in the business's timezone
  dateText: string;        // "November 18" — used in the owner's cancellation email
  language: "en" | "es";
  startedAt: number;
  answered: boolean;       // the customer actually picked up
  prompted: number;        // how many times the options have been spoken
  outcome: string;         // dialed | confirmed | cancelled | transfer | optout | no_answer | failed
};
const reminderCallStates = new Map<string, ReminderCallState>();

// Never call at night: 09:00–20:00 in the BUSINESS's own timezone.
const REMINDER_CALL_START_HOUR = 9;
const REMINDER_CALL_END_HOUR = 20;
// Below this Telnyx balance the sweep stops dialling rather than run the account dry.
const REMINDER_CALL_MIN_BALANCE_USD = 5;

// Local hour (0–23) in a timezone. A bogus zone falls back to noon — the safe hour — because
// returning 0 would silently suppress every reminder call for that business.
function localHourIn(timezone: string, at: Date = new Date()): number {
  try {
    const h = parseInt(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "2-digit", hour12: false }).format(at), 10);
    return Number.isFinite(h) ? ((h % 24) + 24) % 24 : 12;
  } catch { return 12; }
}

// The whole call, spoken in the customer's language. "virtual assistant" is part of the
// script on purpose: the AI never claims to be a person.
function reminderCallLines(rc: ReminderCallState, part: "menu" | "repeat" | "silent"): SpokenLine[] {
  const es = rc.language === "es";
  const name = String(rc.customerName || "").trim();
  const hi = name ? `${es ? "Hola" : "Hi"} ${name}` : (es ? "Hola" : "Hi");
  const options = es
    ? "Para confirmar, presione 1. Para cancelar, presione 2. Para hablar con la oficina, presione 3. Para no recibir más llamadas de recordatorio, presione 9."
    : "To confirm, press 1. To cancel, press 2. To speak with the office, press 3. To stop reminder calls, press 9.";
  if (part === "menu") {
    return [
      es
        ? `${hi}, le habla el asistente virtual de ${rc.businessName}.`
        : `${hi}, this is the virtual assistant for ${rc.businessName}.`,
      es
        ? `Le recuerdo que tiene ${rc.service} mañana a las ${rc.timeText}.`
        : `This is a reminder that you have ${rc.service} tomorrow at ${rc.timeText}.`,
      options,
    ];
  }
  if (part === "repeat") return [es ? "No escuché su elección." : "I didn't hear a choice.", options];
  return [es ? "Gracias, adiós." : "Thank you, goodbye."];
}

// The columns this feature needs, issued by the server on the first sweep so a deploy works
// before 0012_reminder_calls.sql is applied by hand (same pattern as 0008/0010).
let reminderCallSchemaReady = false;
async function ensureReminderCallSchema(sql: any): Promise<void> {
  if (reminderCallSchemaReady) return;
  reminderCallSchemaReady = true;
  try {
    await sql`ALTER TABLE appointment_reminders ADD COLUMN IF NOT EXISTS result TEXT`;
    await sql`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS reminder_calls_opt_out BOOLEAN NOT NULL DEFAULT false`;
  } catch (err) {
    console.warn("[ReminderCall] schema ensure skipped:", String(err).slice(0, 120));
  }
}

// ── Reminder claim schema (0018) ────────────────────────────────────────────
// Issued by the server on its first sweep for the same reason as the block above: a deploy
// must not wait for someone to apply the migration by hand. The unique index is the part
// that matters — it turns "one row of a kind per appointment" into a database rule instead
// of a convention, so a retried booking can never schedule the same reminder twice. The
// duplicate collapse runs first or the index cannot be created: a row that already sent
// outranks an unsent one, otherwise the earliest row wins.
let reminderClaimSchemaReady = false;
async function ensureReminderClaimSchema(sql: any): Promise<void> {
  if (reminderClaimSchemaReady) return;
  try {
    await sql`ALTER TABLE appointment_reminders ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`;
    await sql`ALTER TABLE appointment_reminders ADD COLUMN IF NOT EXISTS provider_message_id TEXT`;
    await sql`
      DELETE FROM appointment_reminders WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY appointment_id, reminder_type
            ORDER BY (status = 'sent') DESC, created_at ASC, id ASC
          ) AS rn
          FROM appointment_reminders
        ) ranked
        WHERE ranked.rn > 1
      )
    `;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS appointment_reminders_appt_kind ON appointment_reminders (appointment_id, reminder_type)`;
    reminderClaimSchemaReady = true;
  } catch (err) {
    // Leave the flag false: a sweep that runs against a table without claimed_at would fail
    // every tick until the process restarted. Retrying next sweep costs one idempotent DDL.
    console.warn("[Reminders] claim schema ensure failed, will retry next sweep:", String(err).slice(0, 120));
  }
}

// Write one outcome to the reminder row and to the log, in the format the owner reads:
// [ReminderCall] appt=<id> to=<last4> status=<outcome>
async function recordReminderCall(rc: ReminderCallState, outcome: string, note?: string, status = "sent"): Promise<void> {
  rc.outcome = outcome;
  console.log(`[ReminderCall] appt=${rc.appointmentId} to=${String(rc.phone || "").slice(-4)} status=${outcome}`);
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return;
  try {
    const sql = neon(dbUrl);
    await sql`
      UPDATE appointment_reminders
      SET status=${status}, channel='voice', result=${outcome}, error_message=${note || null}, updated_at=NOW()
      WHERE id=${rc.reminderId}
    `;
  } catch (err) {
    console.error("[ReminderCall] outcome write failed:", String(err).slice(0, 120));
  }
}

// 2 — cancel the appointment and tell the owner, by email, that the customer cancelled.
async function cancelAppointmentFromReminderCall(rc: ReminderCallState): Promise<void> {
  await recordReminderCall(rc, "cancelled");
  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl) {
    try {
      const sql = neon(dbUrl);
      await sql`UPDATE appointments SET status='cancelled', updated_at=NOW() WHERE id=${rc.appointmentId}`;
    } catch (err) {
      console.error("[ReminderCall] cancel write failed:", String(err).slice(0, 120));
    }
  }
  const es = rc.language === "es";
  const line = es
    ? `Cita cancelada por llamada de recordatorio: ${rc.customerName} — ${rc.service} ${rc.dateText} ${rc.timeText}`
    : `Appointment cancelled by reminder call: ${rc.customerName} — ${rc.service} ${rc.dateText} ${rc.timeText}`;
  await deliverOwnerNotification({
    orgId: rc.organizationId,
    smsFrom: rc.businessNumber,
    smsText: line,
    smsKind: "owner_alert",
    emailSubject: line,
    emailBody: [
      es
        ? "El cliente canceló su cita en la llamada de recordatorio."
        : "The customer cancelled their appointment on the reminder call.",
      "",
      line,
      "",
      `${es ? "Abrir su panel" : "Open your dashboard"}: ${DASHBOARD_NOTIFY_URL}`,
    ].join("\n"),
    emailKind: "appointment_cancelled",
  });
}

// 9 — stop calling this customer. Kept per contact, so it survives a re-booking.
// ONE store for every automated call we place: `contacts.reminder_calls_opt_out` is what the
// reminder sweep already reads, so a caller who presses 9 on a reminder call or on a missed-call
// callback is suppressed in exactly the same place — no reminder call and no callback ever again.
// Never called without an org id: no row may be written without one.
async function optOutContactFromCalls(orgId: string | null, phone: string | null, tag: string): Promise<void> {
  if (!orgId || !phone) return;
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl || !orgId || !phone) return;
  try {
    const sql = neon(dbUrl);
    await sql`
      UPDATE contacts SET reminder_calls_opt_out = true, updated_at = NOW()
      WHERE organization_id = ${orgId} AND phone = ${phone}
    `;
  } catch (err) {
    console.error(`[${tag}] opt-out write failed:`, String(err).slice(0, 120));
  }
}

// ── Spoken opt-out ──────────────────────────────────────────────────────────
// A caller who says "stop" out loud is making the same request as press 9: one
// contacts.reminder_calls_opt_out row, so every dialer (the reminder sweep and the missed-call
// callback) skips that contact afterwards.
//
// Matching runs on the NORMALISED transcript — lowercased, accents stripped, punctuation turned
// into spaces — because speech recognition returns "No me llames más!" as easily as
// "no me llames mas". Multi-word phrases match anywhere in the utterance; a bare "stop" or
// "basta" only counts when it is essentially all the caller said, so "stop by the office at
// nine" is not an opt-out.
const SPOKEN_OPT_OUT_PHRASES: string[] = [
  // English
  "stop calling me", "stop calling us", "stop calling",
  "dont call me again", "do not call me again", "dont call me", "do not call me",
  "dont call again", "do not call again", "never call me again",
  "take me off your list", "take me off the list",
  "remove me from your list", "remove me from the list",
  "opt out", "unsubscribe",
  // Spanish
  "no me llames mas", "no me llame mas", "no me llamen mas",
  "no me vuelva a llamar", "no me vuelvan a llamar",
  "deja de llamarme", "deje de llamarme", "dejen de llamarme",
  "deja de llamar", "deje de llamar", "no llamen mas", "no llamar mas",
  "quitame de la lista", "quitenme de la lista", "saquenme de la lista",
  "no mas llamadas", "pare de llamar", "paren de llamar",
];
// A bare "stop" / "basta" counts only when it is (almost) all the caller said — "stop by the
// office tomorrow" is not an opt-out, so this needs a very short utterance.
const BARE_OPT_OUT_WORDS = ["stop", "basta"];

function normaliseSpoken(text: string): string {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['\u2019`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchesSpokenOptOut(transcript: string): boolean {
  const words = normaliseSpoken(transcript).split(" ").filter(Boolean);
  if (words.length === 0) return false;
  if (words.length <= 2 && words.some((w) => BARE_OPT_OUT_WORDS.includes(w))) return true;
  const joined = ` ${words.join(" ")} `;
  return SPOKEN_OPT_OUT_PHRASES.some((p) => joined.includes(` ${normaliseSpoken(p)} `));
}

// The one write every opt-out path uses — press 9 and a spoken "stop" land in the same row.
async function writeContactOptOut(orgId: string | null, phone: string): Promise<void> {
  await optOutContactFromCalls(orgId, phone, "OptOut");
}

// Turn on speech recognition for the CUSTOMER's audio on an automated call. Only the inbound
// track is transcribed: transcribing our own prompt would match the words "stop reminder calls"
// in the menu we speak. A refused transcription is one log line — press 9 keeps working.
async function startSpokenOptOutListener(cid: string, language: string): Promise<void> {
  try {
    const ok = await cmd(cid, "transcription_start", {
      transcription_engine: "Google",
      transcription_tracks: "inbound",
      transcription_engine_config: {
        transcription_engine: "Google",
        language: language === "es" ? "es-US" : "en-US",
        interim_results: false,
      },
    });
    console.log(`[OptOut] speech listener ${ok ? "on" : "REFUSED"} (cid ${cid.slice(-8)}) — a spoken stop opts out`);
  } catch (err) {
    console.warn("[OptOut] speech listener failed:", String(err).slice(0, 120));
  }
}

async function optOutOfReminderCalls(rc: ReminderCallState): Promise<void> {
  await recordReminderCall(rc, "optout");
  await optOutContactFromCalls(rc.organizationId, rc.phone, "ReminderCall");
}

// Silence, or a key we don't use: say the options once more, then close the call politely.
async function repeatReminderOptionsOrClose(cid: string, rc: ReminderCallState): Promise<void> {
  if (rc.prompted >= 2) {
    await speakLines(cid, reminderCallLines(rc, "silent"), rc.language);
    pendingHangups.add(cid);
    return;
  }
  rc.prompted += 1;
  await speakLines(cid, reminderCallLines(rc, "repeat"), rc.language);
}

// What a keypress does on a reminder call: 1 confirm, 2 cancel, 3 the office, 9 stop calling.
async function handleReminderCallDigit(cid: string, digit: string, rc: ReminderCallState): Promise<void> {
  const es = rc.language === "es";
  // A duplicate press after the call has been answered must not repeat the whole response.
  if (rc.outcome !== "dialed") {
    pendingHangups.add(cid);
    return;
  }
  if (digit === "1") {
    await recordReminderCall(rc, "confirmed");
    await speakLines(cid, [es ? "Gracias, su cita está confirmada. Que tenga un buen día." : "Thank you, you're confirmed. Have a good day."], rc.language);
    pendingHangups.add(cid);
    return;
  }
  if (digit === "2") {
    await cancelAppointmentFromReminderCall(rc);
    await speakLines(cid, [es ? "Su cita ha sido cancelada. Avisaremos a la oficina. Adiós." : "Your appointment has been cancelled. We'll let the office know. Goodbye."], rc.language);
    pendingHangups.add(cid);
    return;
  }
  if (digit === "9") {
    await optOutOfReminderCalls(rc);
    await speakLines(cid, [es ? "No recibirá más llamadas de recordatorio de nuestra parte. Adiós." : "You won't receive reminder calls from us again. Goodbye."], rc.language);
    pendingHangups.add(cid);
    return;
  }
  if (digit === "3") {
    // The same transfer the main line uses: dial the owner's mobile and bridge on answer. If the
    // owner does not pick up, that path already tells the customer someone will call back and
    // alerts the owner — the callback request, taken exactly the way the main line takes it.
    await recordReminderCall(rc, "transfer");
    const pseudo: CallState = {
      callerNumber: rc.phone,
      toNumber: rc.businessNumber,
      dtmfHistory: ["3"],
      startTime: new Date(),
      orgId: rc.organizationId,
      orgName: rc.businessName,
      isDemo: false,
      appointmentIntent: false,
      appointmentBooked: false,
      language: rc.language,
      phase: "menu",
      answered: true,
      callbackSent: false,
      surveySent: false,
      gatherTimeouts: 0,
      transferred: false,
      transferring: false,
      requestedCallback: false,
      voicemail: false,
      callControlId: cid,
    };
    await transferToOwner(cid, pseudo, "reminder_call");
    return;
  }
  await repeatReminderOptionsOrClose(cid, rc);
}

// One due '24h_call' row: decide whether it may be dialled, and dial it.
// Returns what happened so the sweep can count it. A "deferred" row is deliberately left
// 'pending' — the next sweep inside the 9am–8pm window picks it up, and once the appointment is
// in the past it is skipped instead.
async function attemptReminderCall(sql: any, r: any): Promise<"dialed" | "deferred" | "skipped" | "failed"> {
  const apptId = String(r.appointment_id || "");
  const reminderId = String(r.reminder_id || "");
  const last4 = String(r.recipient_phone || "").slice(-4);
  const skip = async (result: string, why: string): Promise<"skipped"> => {
    console.log(`[ReminderCall] appt=${apptId} to=${last4} status=${result} — ${why}`);
    try {
      await sql`
        UPDATE appointment_reminders
        SET status='skipped', channel='voice', result=${result}, error_message=${why}, updated_at=NOW()
        WHERE id=${reminderId}
      `;
    } catch { /* the log line above is the record */ }
    return "skipped";
  };

  const rows = await sql`
    SELECT a.id, a.start_time, a.status, a.service_type, a.title, a.is_demo,
           c.first_name, c.phone, c.preferred_language, c.reminder_calls_opt_out,
           o.name AS org_name, o.timezone AS org_timezone
    FROM appointments a
    LEFT JOIN contacts c ON c.id = a.contact_id
    LEFT JOIN organizations o ON o.id = a.organization_id
    WHERE a.id = ${apptId} LIMIT 1
  `;
  const appt: any = rows[0];
  if (!appt) return await skip("failed", "the appointment no longer exists");
  // Demo bookings are the owner's own test traffic: never dial one.
  if (appt.is_demo) return await skip("skipped", "demo booking — never call a test appointment");
  if (appt.reminder_calls_opt_out) return await skip("skipped", "the customer opted out of reminder calls");
  const apptStatus = String(appt.status || "");
  if (apptStatus !== "confirmed" && apptStatus !== "scheduled") {
    return await skip("skipped", `the appointment is ${apptStatus || "not confirmed"}`);
  }
  const startMs = new Date(appt.start_time).getTime();
  if (!Number.isFinite(startMs) || startMs <= Date.now()) return await skip("skipped", "the appointment time has passed");
  const phone = String(r.recipient_phone || appt.phone || "").trim();
  if (!phone) return await skip("skipped", "no phone number on the appointment");

  const tz = String(appt.org_timezone || "America/Chicago");
  const hour = localHourIn(tz);
  if (hour < REMINDER_CALL_START_HOUR || hour >= REMINDER_CALL_END_HOUR) {
    console.log(`[ReminderCall] appt=${apptId} to=${phone.slice(-4)} deferred — local time ${hour}:00 is outside ${REMINDER_CALL_START_HOUR}:00–${REMINDER_CALL_END_HOUR}:00 (${tz})`);
    return "deferred";
  }

  // Cost guard: never dial on a balance we cannot see running out. An unknown balance is not
  // permission to call — the row waits for the next sweep.
  let balance = telnyxBalanceCache.balance;
  if (balance === null) balance = (await checkTelnyxBalance("reminder-call")).balance;
  if (balance === null) {
    console.log(`[ReminderCall] appt=${apptId} to=${phone.slice(-4)} deferred — Telnyx balance unknown`);
    return "deferred";
  }
  if (balance < REMINDER_CALL_MIN_BALANCE_USD) {
    console.log(`[ReminderCall] skipped — balance $${balance.toFixed(2)}`);
    return await skip("skipped", `Telnyx balance $${balance.toFixed(2)} is below $${REMINDER_CALL_MIN_BALANCE_USD}`);
  }

  const fromRow = await sql`
    SELECT phone_number FROM phone_numbers
    WHERE organization_id = ${r.organization_id} AND is_active = true LIMIT 1
  `;
  const fromNumber = String(fromRow[0]?.phone_number || "");
  if (!fromNumber) return await skip("skipped", "this business has no active phone line to call from");

  const language: "en" | "es" = String(appt.preferred_language || "") === "es" ? "es" : "en";
  const loc = language === "es" ? "es-ES" : "en-US";
  const start = new Date(startMs);
  const rc: ReminderCallState = {
    reminderId,
    appointmentId: apptId,
    organizationId: String(r.organization_id || ""),
    phone,
    businessNumber: fromNumber,
    businessName: String(appt.org_name || "our team"),
    customerName: String(appt.first_name || "").trim(),
    service: String(appt.service_type || appt.title || "your appointment"),
    timeText: new Intl.DateTimeFormat(loc, { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(start),
    dateText: new Intl.DateTimeFormat(loc, { timeZone: tz, month: "long", day: "numeric" }).format(start),
    language,
    startedAt: Date.now(),
    answered: false,
    prompted: 1,
    outcome: "dialed",
  };

  const webhookUrl = `https://${process.env.HOST || "localhost:3000"}/api/telnyx/voice`;
  const cid = await dialOutbound(phone, fromNumber, webhookUrl);
  if (!cid) {
    await recordReminderCall(rc, "failed", "Telnyx rejected the dial", "failed");
    return "failed";
  }
  reminderCallStates.set(cid, rc);
  console.log(`[ReminderCall] appt=${apptId} to=${phone.slice(-4)} status=dialed (cid ${cid.slice(-8)})`);
  try {
    await sql`
      UPDATE appointment_reminders
      SET status='sent', channel='voice', result='dialed', sent_at=NOW(),
          provider_message_id=${cid}, updated_at=NOW()
      WHERE id=${reminderId}
    `;
    await sql`UPDATE appointments SET reminder_sent_at=NOW(), updated_at=NOW() WHERE id=${apptId}`;
  } catch (err) {
    console.error("[ReminderCall] dialled but the row was not updated:", String(err).slice(0, 120));
  }
  return "dialed";
}

// ── Reminder sweep — ONE implementation, two callers ────────────────────────
// GET /api/reminders/process below is kept for an external cron service, but nothing was
// ever pointed at it in production, so due reminder rows sat 'pending' forever and no
// reminder ever went out. The server now runs this same sweep itself on a timer (see the
// bottom of this file), so a reminder fires whether or not anything calls the endpoint.
// Returns the same shape the endpoint answers with.
export type ReminderSweepResult = {
  processed: number; sent: number; failed: number; skipped: number;
  dialled?: number; // reminder CALLS placed this pass
  recovered?: number; // claims abandoned by a dead tick, marked failed (never re-sent)
  expired?: number; // stale follow-ups expired instead of sent
  message?: string; error?: string;
};

// A claim older than this belongs to a tick that is no longer running (it crashed, or the
// process was restarted mid-send). It is failed, never re-sent: a customer can see a
// duplicate, only we can see a failed row.
const REMINDER_CLAIM_STUCK_MS = 15 * 60 * 1000;
// A follow-up later than this is stale — after a long outage "thanks for visiting" would
// arrive days after the visit.
const FOLLOW_UP_MAX_LATENESS_MS = 24 * 60 * 60 * 1000;

async function processDueReminders(): Promise<ReminderSweepResult> {
  try {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      return { processed: 0, sent: 0, failed: 0, skipped: 0, dialled: 0, message: "No database configured" };
    }

    const sql = neon(dbUrl);
    const now = new Date().toISOString();
    await ensureReminderCallSchema(sql);
    await ensureReminderClaimSchema(sql);
    const stuckCutoff = new Date(Date.now() - REMINDER_CLAIM_STUCK_MS).toISOString();
    const followUpCutoff = new Date(Date.now() - FOLLOW_UP_MAX_LATENESS_MS).toISOString();

    // 1. Recover claims nobody is working on. A row that was claimed and then abandoned
    //    (crash, restart, killed process) is marked failed and is NOT sent — the team would
    //    rather have a missing follow-up it can see than a duplicate the customer can see.
    let recovered = 0;
    try {
      const stuck = await sql`
        UPDATE appointment_reminders
        SET status='failed', error_message='claimed but never sent', updated_at=NOW()
        WHERE status='sending' AND claimed_at IS NOT NULL AND claimed_at < ${stuckCutoff}
        RETURNING id
      `;
      recovered = Array.isArray(stuck) ? stuck.length : 0;
    } catch (err) {
      console.error("[Reminders] stuck-claim recovery failed:", String(err).slice(0, 140));
    }
    if (recovered) console.warn(`[Reminders] ${recovered} claim(s) marked failed — claimed but never sent`);

    // 2. Expire stale follow-ups instead of sending them. The 24h/2h reminders keep today's
    //    behaviour: a late reminder is still useful, a "thanks for visiting" a week later
    //    is not.
    let expired = 0;
    try {
      const stale = await sql`
        UPDATE appointment_reminders
        SET status='expired', error_message='expired: follow-up more than 24 hours late', updated_at=NOW()
        WHERE status='pending' AND reminder_type='follow_up' AND scheduled_at < ${followUpCutoff}
        RETURNING id
      `;
      expired = Array.isArray(stale) ? stale.length : 0;
    } catch (err) {
      console.error("[Reminders] stale follow-up expiry failed:", String(err).slice(0, 140));
    }
    if (expired) console.log(`[Reminders] ${expired} stale follow-up(s) expired instead of sent`);

    // 3. CLAIM. One statement, before any provider call: the rows this tick owns become
    //    'sending' atomically, and FOR UPDATE SKIP LOCKED makes a second server or an
    //    overlapping tick step over them instead of sending them a second time. Only the
    //    rows that come back are work.
    // A cancelled business's reminders stop the moment its service ends (owner 2026-11-20). The
    // filter is only added once `organizations.service_ended_at` is known to exist, so a deploy
    // that lands before migration 0019 is applied cannot stop reminders for live customers.
    const serviceEndedColumn = await ensureLifecycleTables(sql as any);
    const due = serviceEndedColumn
      ? await sql`
        UPDATE appointment_reminders
        SET status='sending', claimed_at=NOW(), updated_at=NOW()
        WHERE id IN (
          SELECT id FROM appointment_reminders
          WHERE status='pending' AND scheduled_at <= ${now}
            AND NOT EXISTS (
              SELECT 1 FROM organizations o
              WHERE o.id = appointment_reminders.organization_id
                AND o.service_ended_at IS NOT NULL
            )
          ORDER BY scheduled_at
          LIMIT 50
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id AS reminder_id, appointment_id, organization_id, reminder_type, channel,
                  recipient_phone, recipient_email, message_body
      `
      : await sql`
        UPDATE appointment_reminders
        SET status='sending', claimed_at=NOW(), updated_at=NOW()
        WHERE id IN (
          SELECT id FROM appointment_reminders
          WHERE status='pending' AND scheduled_at <= ${now}
          ORDER BY scheduled_at
          LIMIT 50
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id AS reminder_id, appointment_id, organization_id, reminder_type, channel,
                  recipient_phone, recipient_email, message_body
      `;

    // A reminder is "sent" only when something actually left the building. Email is
    // tried first (it is the channel that delivers); a text is the fallback for a
    // business that opted into texting. When neither is possible the row is marked
    // 'skipped' with the reason, so the dashboard stops counting a send that never
    // happened.
    let sent = 0, failed = 0, skipped = 0, dialled = 0;
    const orgNameCache = new Map<string, string>();
    for (const r of due as any[]) {
      // A reminder CALL is dialled, not emailed: it is the only channel a customer who booked
      // by phone can be reached on, and it needs no carrier approval.
      if (String(r.channel || "") === "voice") {
        const callResult = await attemptReminderCall(sql, r);
        // "deferred" counts as neither sent nor skipped: that row stays pending on purpose.
        if (callResult === "dialed") { dialled++; sent++; }
        else if (callResult === "failed") failed++;
        else if (callResult === "skipped") skipped++;
        else if (callResult === "deferred") {
          // Hand the claim back deliberately: this row is not sent yet (outside calling
          // hours, or a balance we cannot see), and the next tick inside the window must be
          // able to pick it up. Nothing else ever returns a row to 'pending'.
          try {
            await sql`UPDATE appointment_reminders SET status='pending', claimed_at=NULL, updated_at=NOW() WHERE id=${r.reminder_id}`;
          } catch (err) {
            console.error("[Reminders] could not release a deferred claim:", String(err).slice(0, 140));
          }
        }
        continue;
      }
      const type = String(r.reminder_type || "");
      // The claim returns the organization id, not a joined name: one cached lookup per
      // distinct org per sweep keeps the claiming statement a single UPDATE.
      const orgKey = String(r.organization_id || "");
      let orgLabel = orgNameCache.get(orgKey);
      if (orgLabel === undefined) {
        try {
          const orgRows = await sql`SELECT name FROM organizations WHERE id = ${r.organization_id} LIMIT 1`;
          orgLabel = String((orgRows as any[])[0]?.name || "");
        } catch { orgLabel = ""; }
        orgNameCache.set(orgKey, orgLabel);
      }
      const orgName = orgLabel || "our team";
      const messageBody = String(r.message_body || "").trim();

      // Where can this customer be reached? The address stored on the reminder, else
      // the email the contact left when they booked on the web.
      let toEmail = String(r.recipient_email || "").trim();
      if (!toEmail) {
        try {
          const ce = await sql`
            SELECT c.email FROM appointments a
            JOIN contacts c ON c.id = a.contact_id
            WHERE a.id = ${r.appointment_id} LIMIT 1
          `;
          toEmail = String(ce[0]?.email || "").trim();
        } catch { /* no contact email — the text path decides below */ }
      }

      const phoneRow = await sql`
        SELECT phone_number FROM phone_numbers
        WHERE organization_id = ${r.organization_id} AND is_active = true LIMIT 1
      `;
      const fromNum = phoneRow[0]?.phone_number || "";
      const telnyxKey = process.env.TELNYX_API_KEY || "";
      const canText = Boolean(telnyxKey && r.recipient_phone && fromNum)
        && (await smsEnabledForOrg(r.organization_id));

      let channel = "";
      let sendError = "";
      // The provider's own id, when the sender returns one: it is what turns "we think it
      // was sent" into a duplicate we can prove. Email's sender answers true/false only,
      // so an email reminder records no id rather than a made-up one.
      let providerMessageId: string | null = null;
      if (toEmail) {
        const subject = type === "follow_up"
          ? `Thanks for visiting ${orgName}`
          : type === "2h_before"
            ? `Reminder: your appointment at ${orgName} is in 2 hours`
            : `Reminder: your appointment at ${orgName} is tomorrow`;
        const body = [messageBody, "", orgName].join("\n");
        if (await deliverEmail(toEmail, subject, body, "reminder", r.organization_id)) {
          channel = "email";
        } else {
          sendError = "Email send failed";
        }
      }
      if (!channel && canText) {
        // Routed through sendSms() so the reminder is recorded in
        // sms_deliveries and a rejection is visible; the wording is unchanged.
        const smsRes = await sendSms(smsSenderForOrg(fromNum), r.recipient_phone, r.message_body, "reminder");
        if (smsRes.ok) { channel = "sms"; providerMessageId = smsRes.messageId; }
        else sendError = sendError || "Telnyx error";
      }

      if (channel) {
        await sql`UPDATE appointment_reminders SET status='sent', channel=${channel}, sent_at=NOW(), provider_message_id=${providerMessageId}, updated_at=NOW() WHERE id=${r.reminder_id}`;
        await sql`UPDATE appointments SET reminder_sent_at=NOW(), reminder_sent_count=COALESCE(NULLIF(reminder_sent_count,'0')::int+1,1)::text, updated_at=NOW() WHERE id=${r.appointment_id}`;
        sent++;
      } else if (!toEmail && !canText) {
        const reason = r.recipient_phone
          ? "Nothing sent: no email on file and texting is off for this business"
          : "Nothing sent: no email and no phone on file";
        await sql`UPDATE appointment_reminders SET status='skipped', error_message=${reason}, updated_at=NOW() WHERE id=${r.reminder_id}`;
        skipped++;
      } else {
        await sql`UPDATE appointment_reminders SET status='failed', error_message=${sendError || "Delivery failed"}, updated_at=NOW() WHERE id=${r.reminder_id}`;
        failed++;
      }
    }

    return { processed: due.length, sent, failed, skipped, dialled, recovered, expired };
  } catch (err) {
    console.error("[Reminders Cron]", String(err).slice(0, 200));
    return { processed: 0, sent: 0, failed: 0, skipped: 0, dialled: 0, error: String(err).slice(0, 100) };
  }
}

// ── In-process reminder timer ───────────────────────────────────────────────
// Every 5 minutes. Off under test (bun test sets NODE_ENV=test) and when REMINDER_TIMER=off.
// Each run logs one line, so "did the reminders run?" is answerable from the server log.
// REMINDER_TICK_MS is overridable so a test can prove the timer fires without waiting
// five minutes; production leaves it unset.
// ── Three-month credit: internal only, never swept, never advertised ─────────
// Nothing on this timer — or on any other — applies a credit, and no customer-facing surface
// mentions one (owner 2026-11-20). If a customer asks for a credit after cancelling, the team
// applies it by hand in Stripe and records the row in subscription_credits so it is never given
// twice. FOUNDER50 is a different thing and is not touched here.

const REMINDER_TICK_MS = Number(process.env.REMINDER_TICK_MS) || 5 * 60 * 1000;
const reminderTimerOff = process.env.NODE_ENV === "test" || process.env.REMINDER_TIMER === "off";

if (!reminderTimerOff) {
  console.log(`[Reminders] in-process timer armed — sweep every ${REMINDER_TICK_MS / 60000} min`);
  // setInterval does not wait for the previous run. A slow tick (a provider hanging, a
  // stalled query) would otherwise overlap the next one and two ticks would be sending at
  // once. The claim already makes that harmless, but a skipped tick is cheaper and visible.
  // Ticks are never queued up: a missed one is simply missed, five minutes later there is
  // another.
  let reminderTickRunning = false;
  setInterval(() => {
    if (reminderTickRunning) {
      console.log(`[Reminders] tick skipped ${new Date().toISOString()} — the previous tick is still running`);
      return;
    }
    reminderTickRunning = true;
    void (async () => {
      try {
        const startedAt = Date.now();
        const r = await processDueReminders();
        const extra = [
          r.error ? `error=${r.error}` : "",
          r.message ? `note=${r.message}` : "",
          r.recovered ? `recovered=${r.recovered}` : "",
          r.expired ? `expired=${r.expired}` : "",
        ].filter(Boolean).join(" ");
        console.log(`[Reminders] tick ${new Date().toISOString()} processed=${r.processed} sent=${r.sent} failed=${r.failed} skipped=${r.skipped} dialled=${r.dialled || 0} in ${Date.now() - startedAt}ms${extra ? " " + extra : ""}`);
        // Same pass, same timer: the cancellation flow (service end → forward / out-of-service →
        // release) and the 90-day data notice.
        await runCancellationSweep();
        // Same pass, same timer: close calls that never got their hangup.
        const swept = await sweepStaleCalls();
        console.log(`[Sweeper] stale calls ${new Date().toISOString()} closed=${swept.closed}${swept.error ? ` error=${swept.error}` : ""}`);
        // The timer is also a heartbeat for the balance watchdog (internally throttled).
        void checkTelnyxBalance("reminders-timer").catch(() => {});
      } catch (err) {
        console.error("[Reminders] tick failed:", String(err).slice(0, 200));
      } finally {
        reminderTickRunning = false;
      }
    })();
  }, REMINDER_TICK_MS);
}

  // ── Stale-call sweeper ─────────────────────────────────────────────────────
  // A call whose hangup never reached us — the process restarted mid-call, a webhook was
  // dropped, the server was killed while the caller was still on the line — leaves a
  // conversation sitting at status 'active' forever. It never gets an ended_at, so it is
  // invisible to AI-minutes (counted from ended_at - started_at) and it shows up as a call
  // that never finished.
  //
  // Anything still open after six hours is closed here, and the finish time is taken from
  // something that really happened on that call rather than invented: the newest message on
  // the conversation, else its started_at, else the row's own created_at. It runs on the same
  // in-process timer as the reminders (no external cron) and logs one line per pass.
  //
  // Rows that are already marked finished are never touched. The three historical rows that
  // read 'ended' with a NULL ended_at keep their honest blank instead of a made-up duration.
  const STALE_CALL_MS = 6 * 60 * 60 * 1000;

  async function sweepStaleCalls(): Promise<{ closed: number; error?: string }> {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) return { closed: 0 };
    try {
      const sql = neon(dbUrl);
      const cutoff = new Date(Date.now() - STALE_CALL_MS).toISOString();
      const stale = await sql`
        SELECT c.id,
               COALESCE(
                 (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.id),
                 c.started_at,
                 c.created_at
               ) AS ended_at
        FROM conversations c
        WHERE c.type = 'call'
          AND c.status = 'active'::conversation_status
          AND c.ended_at IS NULL
          AND COALESCE(c.started_at, c.created_at) < ${cutoff}::timestamptz
        LIMIT 200
      `;
      for (const row of stale as any[]) {
        await sql`
          UPDATE conversations
          SET status = 'ended'::conversation_status,
              ended_at = ${row.ended_at},
              updated_at = NOW()
          WHERE id = ${row.id} AND ended_at IS NULL
        `;
      }
      return { closed: (stale as any[]).length };
    } catch (err) {
      return { closed: 0, error: String(err).slice(0, 140) };
    }
  }

const freePort = `for _ in $(seq 1 25); do pids=$(lsof -t -iTCP:${PORT} -sTCP:LISTEN 2>/dev/null || true); if [ -z "$pids" ]; then exit 0; fi; kill $pids 2>/dev/null || true; sleep 0.2; done`;

for (let attempt = 1; ; attempt++) {
  await Bun.$`sudo sh -c ${freePort}`.quiet().nothrow();
  try {
    Bun.serve({
      port: PORT, hostname: HOST,
      async fetch(req) {
        const { pathname } = new URL(req.url);

        // ── Request logging (skip health checks) ──────────────────
        if (pathname !== "/api/reminders/process") {
          console.log(`${new Date().toISOString().slice(0,19).replace("T"," ")} ${req.method} ${pathname}`);
        }

        // ── Stale call cleanup (every ~200 requests, remove calls >2h old) ──
        if (Math.random() < 0.005) {
          const cutoff = Date.now() - 2 * 60 * 60 * 1000;
          for (const [cid, cs] of calls) {
            if (cs.startTime.getTime() < cutoff) { calls.delete(cid); pendingHangups.delete(cid); }
          }
          for (const [cid] of callbackStates) {
            if (callbackStates.get(cid) && !callbackStates.get(cid)!.answered) callbackStates.delete(cid);
          }
          // Transfer legs and pending outbound callbacks whose events never arrived are stale.
          transferStates.clear();
          pendingCallbacks.clear();
          // Reminder calls are short; anything still in the map after two hours is a webhook
          // that never arrived.
          for (const [rcCid, rcState] of reminderCallStates) {
            if (rcState.startedAt < cutoff) reminderCallStates.delete(rcCid);
          }
        }

        // ── Telnyx prepaid balance watchdog (opportunistic) ─────────────
        // Nothing external is proven to hit the reminders cron in production, so
        // the watchdog also rides real traffic. Throttled to one Telnyx call per
        // hour inside checkTelnyxBalance(); fire-and-forget so it can never delay
        // or fail a call flow, a webhook or a page request.
        void checkTelnyxBalance(`request ${pathname}`).catch(() => {});

        if (pathname === "/api/telnyx/voice" && req.method === "POST") {
          try {
            const p = await req.json();
            const ev = p.data?.event_type || "";
            const cid = p.data?.payload?.call_control_id || "";
            // One line per delivery, with the event id, so a retry is visible in the log instead
            // of looking like a second keypress (owner report 2026-11-21: 61 POSTs for one call).
            const eventId = String(p.data?.id || "");
            console.log(`[Telnyx] ${ev || "(no event_type)"} event=${eventId || "-"} call=${cid ? cid.slice(-8) : "-"}`);
            if (eventId && telnyxEventSeen(eventId)) {
              console.log(`[Telnyx] duplicate delivery of ${eventId} — answered 200, nothing re-run`);
              return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
            }

            // ── New call: answer → language choice → speak → gather ───────
            if (ev === "call.initiated" || ev === "call_initiated") {
              // One line per call: the English voice and pacing this caller is about to hear.
              logVoiceForCall(cid);
              const toNumber = p.data?.payload?.to || "";
              const fromNumber = p.data?.payload?.from || "";

              // ── Outbound callback call? ──────────────────────────
              const cbInfo = pendingCallbacks.get(cid);
              if (cbInfo) {
                pendingCallbacks.delete(cid);
                callbackStates.set(cid, { ...cbInfo, answered: false, pressed: false });
                // `call.initiated` is the RINGING phase: the customer's phone has not been picked
                // up yet. Nothing may be answered or spoken here — audio sent now plays into a leg
                // nobody is on, so the customer who finally picks up hears silence (the same defect
                // the reminder call had until 11-18). The prompt is spoken from `call.answered`.
                console.log(`[Callback] dialling ${String(cbInfo.callerNumber).slice(-4)} — waiting for answer (cid ${cid.slice(-8)})`);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── Outbound reminder call? ───────────────────────────
              // Dialled by the reminder sweep. `call.initiated` fires at DIAL time — the callee's
              // phone has not even rung yet, let alone been picked up — so NOTHING is spoken here
              // and the leg is not answered. Audio sent now plays into a leg that is not up, which
              // is exactly how the owner's phone rang and he heard silence (reminder bb36f127).
              // The reminder is spoken from `call.answered` below, the moment the customer picks up.
              const rcInit = reminderCallStates.get(cid);
              if (rcInit) {
                console.log(`[ReminderCall] appt=${rcInit.appointmentId} dialling ${String(rcInit.phone).slice(-4)} — waiting for answer (cid ${cid.slice(-8)})`);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── Outbound owner leg of a press-3 transfer? ─────────
              // Same reason: this leg is dialled to the owner's mobile and `call.initiated` is
              // still the ringing phase. It must never fall through to the inbound script below,
              // which would answer the owner's phone with "Welcome! For English, press 1." The
              // bridge happens on `call.answered`.
              const tInit = transferStates.get(cid);
              if (tInit) {
                console.log(`[Transfer] owner leg ${cid.slice(-8)} dialling — waiting for answer`);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── One call, one state ───────────────────────────────
              // A second `call.initiated` for a leg we already know is a duplicate delivery. More
              // than one call-control app can be attached to a number and each sends its own event
              // id, so the event-id dedupe above cannot catch it. Answering and greeting again also
              // REBUILT the call state below at `phase: "language"`, throwing away the menu the
              // caller was already in: their next keypress was answered with "Please press 1 for
              // English, or 2 for Spanish" and press 9 could never reach the voicemail recorder
              // (business line +17279101304, call xHJjdgEA 2026-12-10: "DTMF: 9" twice, no
              // [Voicemail], no record_start). Answer once, greet once.
              if (calls.has(cid) || callbackStates.has(cid) || reminderCallStates.has(cid)
                  || transferStates.has(cid) || endedCalls.has(cid)) {
                console.log(`[CALL] duplicate call.initiated for ${cid.slice(-8)} — this leg is already ${endedCalls.has(cid) ? "ended" : "in progress"}; not answered or greeted again`);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── Regular inbound call ─────────────────────────────
              const org = await getOrgByPhoneNumber(toNumber);
              // Demo is decided by the NUMBER THAT WAS DIALED, not by a missing DB row: the
              // public demo line has a real phone_numbers row, so `!org` was false on every
              // real demo call and the demo script was unreachable in production.
              const isDemo = isDemoPhoneNumber(toNumber);
              const companyName = isDemo ? DEMO_BRAND_NAME : (org?.name || process.env.COMPANY_NAME || DEMO_BRAND_NAME);
              console.log(isDemo
                ? `[CALL] demo line detected (${normalizeE164(toNumber)}) — demo script`
                : `[CALL] business line ${companyName}`);

              // ── Cancelled service: the AI must not answer this number any more ──
              // After the paid month ends a number either forwards (30 days) or plays the short
              // out-of-service message (14 days) before it is released. Nothing is spoken before
              // the call is answered, and the caller is never left on a silent line.
              if (!isDemo && org?.orgId) {
                const disp = await getCancellationDisposition(toNumber);
                if (disp?.action === "out_of_service") {
                  console.log(`[Cancelled] ${normalizeE164(toNumber)} out of service — message, then hangup`);
                  await cmd(cid, "answer");
                  setTimeout(async () => {
                    await speakOnly(cid, OUT_OF_SERVICE_EN, "en");
                    await speakOnly(cid, OUT_OF_SERVICE_ES, "es");
                    armHangup(cid, 5000);
                  }, 600);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (disp?.action === "forward") {
                  console.log(`[Cancelled] ${normalizeE164(toNumber)} forwarding to ${disp.forwardTo}`);
                  await cmd(cid, "answer");
                  const fwdWebhook = `https://${process.env.HOST || "localhost:3000"}/api/telnyx/voice`;
                  const fwdCid = await dialOutbound(disp.forwardTo, toNumber, fwdWebhook);
                  if (fwdCid) {
                    transferStates.set(fwdCid, {
                      inboundCid: cid,
                      ownerPhone: disp.forwardTo,
                      callerNumber: fromNumber,
                      businessNumber: toNumber,
                      language: "en",
                      answered: false,
                      orgId: org.orgId,
                      source: "forward",
                    });
                  } else {
                    // Telnyx refused the leg: say so rather than leave the caller in silence.
                    await speakOnly(cid, OUT_OF_SERVICE_EN, "en");
                    armHangup(cid, 5000);
                  }
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
              }

              // Look up caller history for known callers
              let callerContext: CallerContext | undefined;
              if (org?.orgId) {
                callerContext = await lookupCallerHistory(fromNumber, org.orgId) || undefined;
              }

              // Track call state (start with language selection phase)
              const callState: CallState = {
                callerNumber: fromNumber,
                toNumber,
                dtmfHistory: [],
                startTime: new Date(),
                orgId: org?.orgId || null,
                orgName: org?.name || null,
                isDemo,
                previousVisits: callerContext?.previousVisits || 0,
                callerFirstName: callerContext?.firstName,
                callerContactId: callerContext?.contactId,
                appointmentIntent: false,
                appointmentBooked: false,
                language: "en",
                phase: "language",
                answered: false,
                callbackSent: false,
                surveySent: false,
                gatherTimeouts: 0,
                transferred: false,
                transferring: false,
                requestedCallback: false,
                voicemail: false,
                callControlId: cid,
              };
              // Create the conversation row NOW (at answer) instead of at hangup, so a voicemail
              // recording that lands mid-call has a valid parent row. Deliberately not awaited:
              // a slow database must never delay answering a real caller. Every writer that
              // depends on the row awaits cs.convReady first.
              callState.convReady = ensureCallConversation(callState);
              calls.set(cid, callState);
              await cmd(cid, "answer");
              setTimeout(async () => {
                // Bilingual opening prompt — each language segment gets its OWN voice.
                // Previously one mixed-language string was sent with the default (English) voice,
                // so "Para español, presione 2." was read by Polly.Joanna-Neural with an English accent.
                // Telnyx call-control `speak` audio is queued in order (see SpeakRequest.stop: playback
                // is only interrupted/cleared when an explicit `stop` is sent), so two sequential
                // speak commands are safe and play back-to-back.
                // Listen while this plays: a caller who knows what they want presses during the
                // question, and that press must count (owner report 2026-11-21).
                armMenuListener(cid, ["Welcome! For English, press 1.", "Para español, presione 2."], "en");
                await speakOnly(cid, "Welcome! For English, press 1.", "en");
                await speakOnly(cid, "Para español, presione 2.", "es");
              }, 600);
            }

            // ── Recording saved (voicemail completed) ──────────────
            else if (ev === "call.recording.saved" || ev === "call.recording.saved") {
              // Telnyx sends `recording_urls` (mp3/wav) on current payloads and `recording_url` /
              // `public_recording_url` on older ones — accept all, prefer mp3.
              const payloadUrls = p.data?.payload?.recording_urls || {};
              const recordingUrl: string = payloadUrls.mp3 || payloadUrls.wav
                || p.data?.payload?.recording_url || p.data?.payload?.public_recording_url || "";
              // The durable handle: webhook recording URLs expire, a recording id does not.
              const recordingId: string | null = p.data?.payload?.recording_id || null;
              // Duration is stored only when Telnyx actually reported one.
              const durationMs = parseInt(p.data?.payload?.duration_millis || "0", 10);
              const durationSeconds: number | null = durationMs > 0
                ? Math.round(durationMs / 1000)
                : (parseInt(p.data?.payload?.duration || "0", 10) || null);
              const cs = calls.get(cid);
              // This guard used to require cs.orgId, which made the DEMO ending below
              // unreachable: a caller on the demo line (no organization) left a message, heard
              // the beep, and the call just ended — no ending, no disclosure (owner directive
              // 2026-10-29: the ending must say what the demo was). The org-only work (recording
              // row + owner alert) is now inside its own check, so a business call behaves
              // exactly as before and a demo call still stores nothing.
              forgetVoicemailRecording(cid); // the audio arrived — the 60 s backstop is done
              // Demo line: drop the carrier's copy of the message (see deleteTelnyxRecording).
              if (cs && cs.isDemo && recordingId) void deleteTelnyxRecording(recordingId);
              if (cs && recordingUrl) {
                cs.voicemail = true; // this call was a voicemail, not a normal completion
                if (cs.orgId && !cs.isDemo) {
                  const stored = await saveVoicemailRecording(cs, recordingUrl, durationSeconds, recordingId);
                  // The owner is told only once the audio really exists AND really landed in the
                  // dashboard: "listen here" must never point at a recording that is not there.
                  // The send is not awaited — the webhook answers Telnyx without waiting on email.
                  if (stored && !cs.voicemailAlerted) {
                    cs.voicemailAlerted = true;
                    void notifyOwnerOfVoicemail(cs.orgId, cs.callerNumber, cs.toNumber, cs.language || "en")
                      .catch((err) => console.error("[Voicemail] owner alert failed:", String(err).slice(0, 120)));
                  } else if (!stored) {
                    console.error(`[Voicemail] audio for ${cs.callerNumber} could not be stored — no owner alert was sent`);
                  }
                }
                const es = (cs.language || "en") === "es";
                if (cs.isDemo) {
                  // Demo ending: say plainly what they just heard (owner directive) — in the
                  // caller's language. Spanish used to promise "we received your message, we'll
                  // contact you shortly" on a demo line that stores nothing and calls nobody back.
                  await speakLines(cid, es ? DEMO_ES.voicemail : DEMO_EN.voicemail, es ? "es" : "en");
                } else {
                  await speakOnly(cid, es
                    ? "Gracias. Recibimos su mensaje. Le contactaremos pronto. Adiós."
                    : "Thank you. We received your message. We'll get back to you shortly. Goodbye.", cs.language || "en");
                }
                pendingHangups.add(cid);
              }
              return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
            }

            // ── Owner answered for a transfer → bridge caller to owner ──
            else if (ev === "call.answered") {
              // The customer answered our missed-call callback — the first moment audio can
              // actually reach them, because nothing is spoken at dial time any more.
              const cbAnswered = callbackStates.get(cid);
              if (cbAnswered) {
                cbAnswered.answered = true;
                console.log(`[Callback] answered — speaking the callback prompt (cid ${cid.slice(-8)})`);
                void startSpokenOptOutListener(cid, cbAnswered.language);
                // A short beat so the media path is up before the first word. `speakLines` (not
                // `speakOnly`) so the return value tells us whether Telnyx accepted anything.
                setTimeout(async () => {
                  const spoken = await speakLines(cid, callbackMenuLines(cbAnswered), cbAnswered.language);
                  // Telnyx refused every line: no `call.speak.ended` will ever arrive, so the
                  // gather would never arm and the customer would hear silence again. Close the
                  // dead line instead of leaving it open.
                  if (spoken === 0) {
                    console.error(`[Callback] the prompt could not be spoken (cid ${cid.slice(-8)}) — hanging up`);
                    const hungUp = await cmd(cid, "hangup");
                    if (!hungUp) console.error(`[Callback] hangup was rejected for cid ${cid.slice(-8)}`);
                  }
                }, 300);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // The customer picked up the reminder call — from here a silence means "no"
              // choice", not "no answer".
              const rcAnswered = reminderCallStates.get(cid);
              if (rcAnswered) {
                rcAnswered.answered = true;
                console.log(`[ReminderCall] appt=${rcAnswered.appointmentId} answered — speaking the reminder (cid ${cid.slice(-8)})`);
                void startSpokenOptOutListener(cid, rcAnswered.language);
                // The first moment audio can actually reach this customer. A short beat so the
                // media path is up before the first word; nothing is queued after the last line,
                // so the single 10 s DTMF gather still arms on the final `call.speak.ended`.
                setTimeout(async () => {
                  const spoken = await speakLines(cid, reminderCallLines(rcAnswered, "menu"), rcAnswered.language);
                  // Telnyx refused every line: no `call.speak.ended` will ever arrive, so the
                  // gather would never arm and the customer would hear silence again. Say so and
                  // close the call instead of leaving a dead line open.
                  if (spoken === 0) {
                    console.error(`[ReminderCall] appt=${rcAnswered.appointmentId} the reminder could not be spoken (cid ${cid.slice(-8)}) — hanging up`);
                    const hungUp = await cmd(cid, "hangup");
                    if (!hungUp) console.error(`[ReminderCall] hangup was rejected for cid ${cid.slice(-8)}`);
                  }
                }, 300);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              const t = transferStates.get(cid);
              if (t) {
                t.answered = true;
                const inbound = calls.get(t.inboundCid);
                const bridged = await cmd(t.inboundCid, "bridge", { call_control_id: cid });
                if (bridged && inbound) inbound.transferred = true;
                // Log `bridged` only when the bridge command actually succeeded.
                await recordTransferEvent({
                  organizationId: t.orgId,
                  callerNumber: t.callerNumber,
                  targetNumber: t.ownerPhone,
                  outcome: bridged ? "bridged" : "failed",
                  language: t.language,
                  source: t.source,
                });
                console.log(`[Transfer] Owner answered; bridge ${bridged ? "ok" : "FAILED"} ${t.inboundCid.slice(-8)} <-> ${cid.slice(-8)}`);
              }
              return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
            }

            // ── Speak ended → gather or hangup ─────────────────────────
            else if (ev === "call.speak.ended") {
              // Voicemail: the prompt has finished playing — THIS is when the recording may start.
              // Arming it earlier (the old 800 ms timer after `speak` was accepted) put the beep in
              // the middle of the prompt and recorded our own instruction over the caller.
              const vPrompt = pendingVoicemailPrompts.get(cid);
              if (vPrompt) {
                if (Date.now() - vPrompt.armedAt < VOICEMAIL_PROMPT_MIN_MS) {
                  // A segment we flushed with stop:"all" ending — not the prompt.
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                clearTimeout(vPrompt.timer);
                pendingVoicemailPrompts.delete(cid);
                speakSegments.delete(cid);
                await beginVoicemailRecording(cid);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // Callback call: the LAST queued line of the prompt arms ONE 10-second DTMF gather —
              // which is what makes "press 1" pressable at all. Nothing used to arm a gather on a
              // callback leg, so `call.dtmf.received` never arrived and the press-1 handler below
              // was dead code. Segments are counted so a multi-sentence prompt arms the gather
              // once, when the audio has actually finished, never mid-prompt.
              const cbSpeak = callbackStates.get(cid);
              if (cbSpeak) {
                const cbSegsLeft = speakSegments.get(cid) || 0;
                if (cbSegsLeft > 1) {
                  speakSegments.set(cid, cbSegsLeft - 1);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                speakSegments.delete(cid);
                // A goodbye is playing: close the call when it ends, never re-arm a gather over it.
                if (pendingHangups.has(cid)) {
                  pendingHangups.delete(cid);
                  armHangup(cid, 1200);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                // A press is already being handled (transfer, opt-out, goodbye): nothing re-arms.
                if (cbSpeak.pressed || cbSpeak.spokenOptOut) {
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                // Press 1 opened the real booking conversation: its prompts gather exactly the way
                // an inbound booking does (8 s, one at a time, hangup once the goodbye is queued).
                if (cbSpeak.callState) {
                  finishSpeaking(cid);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                // The menu: one 10 s DTMF gather, armed when the last line has finished playing.
                armGather(cid, { type: "dtmf", minimum_digits: 1, maximum_digits: 1, timeout_millis: 10000 });
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // Reminder call: the last queued line arms ONE 10-second DTMF gather, or hangs up
              // once the goodbye has played.
              const rcSpeak = reminderCallStates.get(cid);
              if (rcSpeak) {
                const segs = speakSegments.get(cid) || 0;
                if (segs > 1) {
                  speakSegments.set(cid, segs - 1);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                speakSegments.delete(cid);
                if (pendingHangups.has(cid)) {
                  pendingHangups.delete(cid);
                  armHangup(cid, 1200);
                } else if (rcSpeak.outcome === "dialed") {
                  armGather(cid, { type: "dtmf", minimum_digits: 1, maximum_digits: 1, timeout_millis: 10000 });
                }
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              const speakCs = calls.get(cid);
              if (speakCs?.transferring) {
                // Dialing the owner — wait for the bridge; do not re-prompt. The segment counter
                // still has to be released: "Transferring now. Please hold." ends while we are
                // ringing the owner, and a counter left standing meant the NEXT line on this leg
                // (the "we'll call you back" one when the owner misses) never reached
                // finishSpeaking — so the caller was never hung up and sat on a dead line.
                const leftWhileTransferring = Math.max(0, (speakSegments.get(cid) || 1) - 1);
                if (leftWhileTransferring === 0) speakSegments.delete(cid);
                else speakSegments.set(cid, leftWhileTransferring);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // `call.speak.ended` fires once PER speak command and the segments of a queued
              // prompt finish seconds apart, so wait for the last one: only then hang up (or
              // arm the single DTMF gather). Without this a multi-line goodbye was cut off
              // part-way and every extra segment armed another gather.
              const segsLeft = speakSegments.get(cid) || 0;
              if (segsLeft > 1) {
                speakSegments.set(cid, segsLeft - 1);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              speakSegments.delete(cid);
              finishSpeaking(cid);
            }

            // ── DTMF pressed ───────────────────────────────────────
            // ── Spoken opt-out on an automated call ──────────────────
            // A caller who says "stop" instead of pressing 9 is making the same request: one
            // contacts.reminder_calls_opt_out row (the store every dialer reads), a short
            // confirmation in the language of the call, and the call ends.
            else if (ev === "call.transcription") {
              const td = p.data?.payload?.transcription_data || {};
              const transcript = String(td.transcript || "");
              // Only a FINAL transcript may opt someone out — an interim result fires on half a
              // word. `transcription_track` must never be our own outbound prompt.
              const isFinal = td.is_final !== false;
              const fromCallee = td.transcription_track !== "outbound";
              const rcSpoken = reminderCallStates.get(cid);
              const cbSpoken = callbackStates.get(cid);
              if (isFinal && fromCallee && transcript && (rcSpoken || cbSpoken) && matchesSpokenOptOut(transcript)) {
                const lang = (rcSpoken?.language || cbSpoken?.language || "en") === "es" ? "es" : "en";
                const es = lang === "es";
                console.log(`[OptOut] spoken opt-out heard on call ${cid.slice(-8)}: "${transcript.slice(0, 60)}"`);
                if (rcSpoken) {
                  if (rcSpoken.outcome !== "optout") await optOutOfReminderCalls(rcSpoken);
                } else if (cbSpoken) {
                  cbSpoken.spokenOptOut = true;
                  await writeContactOptOut(cbSpoken.orgId, cbSpoken.callerNumber);
                  console.log(`[Callback] caller said stop — opted out ${String(cbSpoken.callerNumber).slice(-4)}`);
                }
                const spoken = await speakLines(cid, [es
                  ? "Entendido. No recibirá más llamadas automáticas de nuestra parte. Adiós."
                  : "Understood. You won't receive automated calls from us again. Goodbye."], lang);
                if (spoken === 0) await cmd(cid, "hangup");
                else pendingHangups.add(cid);
              }
              return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
            }
            else if (ev === "call.dtmf.received" || ev === "dtmf.received") {
              const digit = p.data?.payload?.digit || "";
              console.log(`DTMF: ${digit} — call ${cid.slice(-8)}`);

              // ── Callback call DTMF? ─────────────────────────────
              const cbState = callbackStates.get(cid);
              if (cbState) {
                const es = cbState.language === "es";
                const cbRespond = () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });

                // One press is handled once. Telnyx can deliver the same digit twice (duplicate
                // gathers, provider retries) — on a callback that would mean a second booking from
                // the same press, so the same 700 ms guard the main line uses applies here too.
                {
                  const cbNow = Date.now();
                  const cbPrev = lastDtmf.get(cid);
                  if (cbPrev && cbPrev.digit === digit && cbNow - cbPrev.ts < 700) {
                    console.log(`[Callback] duplicate ${digit} ignored (+${cbNow - cbPrev.ts}ms)`);
                    return cbRespond();
                  }
                  lastDtmf.set(cid, { digit, ts: cbNow });
                }
                gatherActive.delete(cid); promptGathers.delete(cid); // this press satisfied the active gather

                // Press 1 opened the real booking conversation: these digits belong to it, not to
                // the menu (slots 1-4, then the waitlist offer if there was no availability).
                const bcs = cbState.callState;
                if (bcs) {
                  if (bcs.phase === "booking_slots") {
                    await handleBookingPhase(cid, digit, bcs);
                    // A booked appointment (or a waitlist decision) ends this conversation: nothing
                    // else may be booked from a stray key.
                    if (bcs.appointmentBooked || bcs.phase === "menu") cbState.pressed = true;
                    return cbRespond();
                  }
                  if (bcs.phase === "waitlist") {
                    if (digit === "1") {
                      if (bcs.orgId && bcs.callerNumber) {
                        const today = new Date();
                        const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
                        await addToWaitlist(bcs.callerNumber, bcs.orgId, date, bcs.callerFirstName || "Caller");
                      }
                      await speakOnly(cid, es
                        ? "Está en la lista de espera. El equipo puede ver que está esperando. Gracias. Adiós."
                        : "You're on the waitlist. The team can see you are waiting. Thank you. Goodbye.", cbState.language);
                    } else {
                      await speakOnly(cid, es
                        ? "Gracias. Avisaremos al equipo de su llamada. Adiós."
                        : "Thanks. We'll let the team know you called. Goodbye.", cbState.language);
                    }
                    bcs.phase = "menu";
                    pendingHangups.add(cid);
                    return cbRespond();
                  }
                }
                // One press is handled once: a duplicate delivery after the goodbye must not
                // re-speak it, re-book it or re-dial the owner.
                if (cbState.pressed) return cbRespond();
                cbState.answered = true;

                if (digit === "1") {
                  // Real booking with live availability — the same flow a caller on the business
                  // line gets: next open slots in the org's timezone, a real appointment row, the
                  // owner's "New booking" email and the 24h reminder call. Nothing is written
                  // without an org id, so a leg with no org gets the honest callback instead.
                  cbState.outcome = "booked";
                  if (!cbState.orgId) {
                    cbState.pressed = true;
                    await speakOnly(cid, es
                      ? "Gracias. Avisaremos al equipo de su llamada y alguien lo contactará pronto. Adiós."
                      : "Thank you. We'll let the team know you called and someone will reach out shortly. Goodbye.", cbState.language);
                    pendingHangups.add(cid);
                    return cbRespond();
                  }
                  let firstName: string | undefined;
                  try {
                    firstName = (await lookupCallerHistory(cbState.callerNumber, cbState.orgId))?.firstName || undefined;
                  } catch { /* the booking still works with the default name */ }
                  const bcsNew: CallState = {
                    callerNumber: cbState.callerNumber,
                    toNumber: cbState.businessNumber,
                    dtmfHistory: ["1"],
                    startTime: new Date(),
                    orgId: cbState.orgId,
                    orgName: cbState.orgName,
                    isDemo: false,
                    previousVisits: 0,
                    callerFirstName: firstName,
                    appointmentIntent: true,
                    appointmentBooked: false,
                    language: cbState.language,
                    phase: "booking_slots",
                    answered: true,
                    callbackSent: true,
                    surveySent: false,
                    gatherTimeouts: 0,
                    transferred: false,
                    transferring: false,
                    requestedCallback: false,
                    voicemail: false,
                    callControlId: cid,
                  };
                  cbState.callState = bcsNew;
                  calls.set(cid, bcsNew); // so speak.ended/hangup take the normal booking path
                  await startVoiceBooking(cid, bcsNew);
                  return cbRespond();
                }

                if (digit === "3") {
                  // The same transfer the main line uses: dial the org's transfer number from the
                  // business line and bridge on answer, recorded in transfer_events as `callback`.
                  // If the owner never answers, the caller is told someone will call back and the
                  // owner is alerted — that path is shared with the reminder call, not duplicated.
                  cbState.outcome = "transfer";
                  cbState.pressed = true;
                  await transferToOwner(cid, callbackCallState(cbState, cid), "callback");
                  return cbRespond();
                }

                if (digit === "9") {
                  // The store the reminder sweep already reads. Never written without an org id.
                  cbState.outcome = "optout";
                  cbState.pressed = true;
                  await optOutContactFromCalls(cbState.orgId, cbState.callerNumber, "Callback");
                  await speakOnly(cid, es
                    ? "No recibirá más llamadas de nuestra parte. Adiós."
                    : "You won't receive any more calls from us. Goodbye.", cbState.language);
                  pendingHangups.add(cid);
                  return cbRespond();
                }

                // A key we don't use: say the options once more, then close the call politely.
                if ((cbState.prompted || 0) >= 1) {
                  cbState.pressed = true;
                  await speakOnly(cid, callbackGoodbyeLine(cbState.language), cbState.language);
                  pendingHangups.add(cid);
                } else {
                  cbState.prompted = 1;
                  await speakOnly(cid, callbackRepeatLine(cbState.language), cbState.language);
                }
                return cbRespond();
              }

              // Idempotency: one press can be delivered more than once (duplicate armed
              // gathers, provider retries). Repeating the whole response for the same digit
              // within 700 ms is what made the demo feel like it replayed the options.
              {
                const now = Date.now();
                const prevPress = lastDtmf.get(cid);
                if (prevPress && prevPress.digit === digit && now - prevPress.ts < 700) {
                  console.log(`[DTMF] duplicate ${digit} ignored (+${now - prevPress.ts}ms)`);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                lastDtmf.set(cid, { digit, ts: now });
              }
              gatherActive.delete(cid); promptGathers.delete(cid); // this press satisfied the active gather

              // ── Reminder call: 1 confirm, 2 cancel, 3 office, 9 stop ──
              const rcDtmf = reminderCallStates.get(cid);
              if (rcDtmf) {
                rcDtmf.answered = true;
                await handleReminderCallDigit(cid, digit, rcDtmf);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // Track DTMF in call state (cap at 50 to prevent memory issues from spam)
              const cs = calls.get(cid);
              if (cs) {
                cs.dtmfHistory.push(digit);
                if (cs.dtmfHistory.length > 50) cs.dtmfHistory = cs.dtmfHistory.slice(-50);
              }

              // ── Language selection phase ────────────────────────
              let answerInMenu = false;
              if (cs?.phase === "language") {
                if (digit === "1") {
                  cs.language = "en";
                  cs.phase = "menu";
                  cs.answered = true; // caller interacted — mark as answered
                  if (cs.isDemo) {
                    // On the demo line the business IS the product, so the caller hears
                    // "ReceptionAI" — never the name of the org that happens to own the number
                    // (Carm Marketing LLC) — and a caller we really know is welcomed back by
                    // name. Body, beats and the single gather are unchanged.
                    const backName = returningCallerName(cs, DEMO_BRAND_NAME);
                    const opener = backName
                      ? `Welcome back, ${backName}! Thank you for calling ${DEMO_BRAND_NAME}.`
                      : DEMO_GREETING_OPENER;
                    // First English line carries stop:"all" — Telnyx then drops the Spanish
                    // leg still queued behind the language prompt ("stop current audio and
                    // clear the queue"), so a caller who pressed 1 no longer hears
                    // "Para español, presione 2" after choosing English.
                    armMenuListener(cid, [opener, ...DEMO_EN.greeting.slice(1)], "en");
                    await speakWithQueueControl(cid, opener, "en", "all");
                    // The opener is issued outside speakLines(), so give it the same beat before
                    // the next idea that the other segments get.
                    await paceGap("en");
                    await speakLines(cid, DEMO_EN.greeting.slice(1), "en");
                  } else {
                    const greeting = buildGreetingLines(cs.orgName || DEMO_BRAND_NAME, "en", callerContextFor(cs));
                    await speakMenu(cid, greeting, "en");
                  }
                } else if (digit === "2") {
                  cs.language = "es";
                  cs.phase = "menu";
                  cs.answered = true; // caller interacted — mark as answered
                  // Same shape as the English branch: the menu is a LIST, spoken one option per
                  // utterance with real beats. The old code spoke one 40-word sentence (and for a
                  // business line it spoke only element [0] of the greeting).
                  const backName = cs.isDemo ? returningCallerName(cs, DEMO_BRAND_NAME) : null;
                  const greeting = cs.isDemo
                    ? (backName
                      ? [`¡Bienvenido de nuevo, ${backName}! Gracias por llamar a ${DEMO_BRAND_NAME}.`, ...DEMO_ES.greeting.slice(1)]
                      : DEMO_ES.greeting)
                    : buildGreetingLines(cs.orgName || DEMO_BRAND_NAME, "es", callerContextFor(cs));
                  armMenuListener(cid, greeting, "es");
                  await speakSpanishGreeting(cid, greeting);
                } else if (digit === "3" || digit === "4" || digit === "5" || digit === "9") {
                  // A MENU key pressed at the language prompt is a language choice and a menu
                  // choice at once: the caller wants that option now. Answering "Please press 1
                  // for English, or 2 for Spanish" threw the press away, so a caller who pressed 9
                  // first never reached the voicemail recorder at all.
                  cs.language = "en";
                  cs.phase = "menu";
                  cs.answered = true;
                  answerInMenu = true;
                  // No return: the menu below answers this same digit.
                } else {
                  await speakOnly(cid, `Please press 1 for English, or 2 for Spanish.`, "en");
                }
                if (!answerInMenu) return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── Reschedule phases ──────────────────────────
              if (cs?.phase?.startsWith("reschedule_") || cs?.phase === "survey" || cs?.phase === "waitlist") {
                await handleReschedulePhase(cid, digit, cs);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // ── Booking slot selection phase ────────────────
              if (cs?.phase === "booking_slots") {
                await handleBookingPhase(cid, digit, cs);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── Menu phase ──────────────────────────────────────
              const lang = cs?.language || "en";
              const es = lang === "es";

              if (digit === "1") {
                if (cs) cs.appointmentIntent = true;
                const isDemo = !!cs?.isDemo;
                if (isDemo) {
                  if (es) {
                    await speakMenu(cid, DEMO_ES.book, "es");
                  } else {
                    if (cs) cs.demoTurns = (cs.demoTurns || 0) + 1;
                    await speakMenu(cid, DEMO_EN.book, "en");
                  }
                } else if (cs) {
                  // Real voice booking: fetch next available slots and offer them over DTMF
                  await startVoiceBooking(cid, cs);
                }
              }

              else if (digit === "2") {
                if (es) {
                  await speakMenu(cid, !cs?.isDemo ? DEMO_ES.pricing : ES_PRICING_LINES, "es");
                } else if (!cs?.isDemo) {
                  if (cs) cs.demoTurns = (cs.demoTurns || 0) + 1;
                  await speakMenu(cid, DEMO_EN.pricing, "en");
                } else {
                  await speakMenuOnly(cid, "ReceptionAI plans: Starter at $99 a month, Growth at $199, and Scale at $399. Visit our website to sign up.", "en");
                }
              }

              else if (digit === "3") {
                const isDemo = !!cs?.isDemo;
                if (isDemo) {
                  if (es) {
                    await speakMenu(cid, DEMO_ES.transfer, "es");
                  } else {
                    if (cs) cs.demoTurns = (cs.demoTurns || 0) + 1;
                    await speakMenu(cid, DEMO_EN.transfer, "en");
                  }
                  pendingHangups.add(cid);
                } else if (cs) {
                  await transferToOwner(cid, cs);
                }
              }

              else if (digit === "4") {
                // Demo line: no DB, so don't walk into the reschedule flow and read a menu.
                // Spanish used to FALL THROUGH here into the reschedule lookup, which then
                // answered a Spanish caller with an English line ("I can't look up appointments
                // in demo mode") — the long-standing "Spanish caller pressing 4 hears English"
                // bug. Spanish now gets its own demo answer, exactly like English.
                if (!cs?.isDemo) {
                  if (es) {
                    await speakMenu(cid, DEMO_ES.reschedule, "es");
                  } else {
                    if (cs) cs.demoTurns = (cs.demoTurns || 0) + 1;
                    await speakMenu(cid, DEMO_EN.reschedule, "en");
                  }
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                // Start rescheduling flow
                if (cs) { cs.phase = "reschedule_lookup"; }
                await speakOnly(cid, es
                  ? "Déjeme buscar su cita. ¿Bajo qué número de teléfono está registrada? Ingrese los dígitos."
                  : "Let me look up your appointment. Enter the phone number it's under, digit by digit.", lang);
                // Use a gather with more digits for phone entry
                setTimeout(() => cmd(cid, "gather", {
                  type: "dtmf", minimum_digits: 10, maximum_digits: 11, timeout_millis: 10000,
                }), 500);
              }

              else if (digit === "5") {
                if (!cs?.isDemo) {
                  if (es) {
                    await speakMenu(cid, DEMO_ES.hours, "es");
                  } else {
                    if (cs) cs.demoTurns = (cs.demoTurns || 0) + 1;
                    await speakMenu(cid, DEMO_EN.hours, "en");
                  }
                } else {
                  await speakMenuOnly(cid, es
                    ? "Déjeme verificar la disponibilidad. Tenemos citas disponibles de lunes a viernes de 9 AM a 5 PM. Visite nuestro sitio web para ver horarios específicos o presione 1 para agendar."
                    : "Let me check availability. We have appointments Monday through Friday 9 AM to 5 PM. Visit our website for specific times or press 1 to schedule.", lang);
                }
              }

              else if (digit === "9") {
                // Voicemail: one prompt, one recording, one alert. A second 9 must not re-speak the
                // prompt, re-arm a listener or email the owner again — and the owner is not told
                // anything until a recording really exists (owner report 2026-11-21: four "Nuevo
                // mensaje de voz" emails for a call that recorded nothing, one per 9 press).
                if (cs && (cs.voicemail || voicemailRecording.has(cid) || pendingVoicemailPrompts.has(cid))) {
                  console.log(`[Voicemail] second 9 ignored on call ${cid.slice(-8)} — a message is already being taken`);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (cs) {
                  cs.answered = true;
                  cs.voicemail = true; // persisted as conversations.status = 'voicemail' at hangup
                  cs.phase = "menu";
                }
                await startVoicemailRecording(cid, lang);
              }

              else {
                if (!cs?.isDemo) {
                  // Options once, in the same wording the greeting used — in the caller's language.
                  if (es) {
                    await speakMenu(cid, DEMO_ES.notHeard, "es");
                  } else {
                    if (cs) cs.demoTurns = (cs.demoTurns || 0) + 1;
                    await speakMenu(cid, DEMO_EN.notHeard, "en");
                  }
                } else {
                  await speakMenuOnly(cid, es
                    ? "Lo siento, no entendí. " + buildShortPrompt("es")
                    : "Sorry, I didn't get that. " + buildShortPrompt("en"), lang);
                }
              }
            }

            // ── Gather ended (timeout, no DTMF) ─────────────────────
            else if (ev === "call.gather.ended") {
              gatherActive.delete(cid);
              promptGathers.delete(cid);
              // Callback call: silence repeats the menu ONCE, then the call closes politely. Never
              // leave the line open, never speak into a leg nobody is on.
              const cbGather = callbackStates.get(cid);
              if (cbGather) {
                const gatheredCb = String(p.data?.payload?.digits ?? "").trim();
                const cbDone = () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                // A gather that ended WITH digits is answered by call.dtmf.received, which owns the
                // response; a press already handled owns the goodbye.
                if (gatheredCb || cbGather.pressed) return cbDone();
                if (cbGather.callState) {
                  // Silence mid-booking: there is no menu to fall back to on a callback.
                  cbGather.pressed = true;
                  await speakOnly(cid, callbackGoodbyeLine(cbGather.language), cbGather.language);
                  pendingHangups.add(cid);
                  return cbDone();
                }
                if ((cbGather.prompted || 0) >= 1) {
                  cbGather.pressed = true;
                  await speakOnly(cid, callbackGoodbyeLine(cbGather.language), cbGather.language);
                  pendingHangups.add(cid);
                } else {
                  cbGather.prompted = 1;
                  await speakLines(cid, callbackMenuLines(cbGather), cbGather.language);
                }
                return cbDone();
              }
              // Reminder call: silence gets the options once more, then a polite goodbye.
              const rcGather = reminderCallStates.get(cid);
              if (rcGather) {
                const gatheredRc = String(p.data?.payload?.digits ?? "").trim();
                if (!gatheredRc) {
                  if (rcGather.outcome === "dialed") await repeatReminderOptionsOrClose(cid, rcGather);
                  else pendingHangups.add(cid);
                }
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              const cs = calls.get(cid);
              // Telnyx fires `call.gather.ended` BOTH when the gather times out AND when it
              // completes with digits — the payload then carries `digits` (status "valid").
              // Only a gather that ended with NO digits means the caller stayed silent. Without
              // this check every valid keypress ALSO ran the silence logic below, so each press
              // got its correct answer followed by a second, contradicting prompt ("Take your
              // time. Press 1 to ..." / "I didn't hear anything") — the owner's 2026-10-28
              // "still duplicating the message" report. The press itself is answered exactly
              // once by the `call.dtmf.received` branch above, which owns the response.
              const gatheredDigits = String(p.data?.payload?.digits ?? "").trim();
              if (gatheredDigits) {
                console.log(`[Gather] ended with digits "${gatheredDigits}" — answered by dtmf.received, no silence prompt`);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // ── Demo line: never replay the whole option list (owner report 2026-10-28) ──
              // After the caller has had a response, 8s of silence means they're done — close
              // the call honestly instead of re-announcing the options. Only the very first
              // silence gets one gentle nudge.
              if (cs && cs.isDemo && !(cs.phase || "").startsWith("reschedule_")) {
                // Both languages (Spanish used to fall through to "No escuché nada" + the whole
                // option list after every silence, in the caller's language but never closing).
                const dlang = (cs.language || "en") === "es" ? "es" : "en";
                const script = dlang === "es" ? DEMO_ES : DEMO_EN;
                if (!cs.demoNudged) {
                  // One gentle nudge, once. The old code parked a -1 in demoTurns, which the
                  // next `demoTurns + 1` turned back into 0/falsy, so the nudge repeated after
                  // every press and the closing ("I'll let you go") never arrived.
                  cs.demoNudged = true;
                  setTimeout(() => { speakLines(cid, script.nudge, dlang).catch(() => {}); }, 300);
                } else {
                  pendingHangups.add(cid);
                  setTimeout(() => { speakLines(cid, script.closing, dlang).catch(() => {}); }, 300);
                }
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // Handle reschedule/waitlist timeouts — return to menu
              if (cs?.phase?.startsWith("reschedule_") || cs?.phase === "waitlist" || cs?.phase === "booking_slots") {
                cs.phase = "menu";
                const lang = cs.language || "en";
                const es = lang === "es";
                setTimeout(() => speakOnly(cid, es
                  ? "No escuché nada. Volviendo al menú. " + buildShortPrompt("es")
                  : "I didn't hear anything. Back to the menu. " + buildShortPrompt("en"), lang), 300);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              // Track consecutive timeouts — after 2, offer voicemail
              if (cs) cs.gatherTimeouts = (cs.gatherTimeouts || 0) + 1;
              if (cs && cs.gatherTimeouts >= 2 && !cs.answered) {
                const lang = cs.language || "en";
                const es = lang === "es";
                cs.gatherTimeouts = 0;
                setTimeout(() => speakOnly(cid, es
                  ? "Parece que tiene dificultades con el menú. Presione 9 para dejar un mensaje de voz, o espere para intentar de nuevo."
                  : "It seems you're having trouble with the menu. Press 9 to leave a voicemail, or wait to try again.", lang), 300);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }
              const lang = cs?.language || "en";
              const es = lang === "es";
              setTimeout(() => speakOnly(cid, es
                ? "No escuché nada. " + buildShortPrompt("es")
                : "I didn't hear anything. " + buildShortPrompt("en"), lang), 500);
            }

            // ── Hangup ──────────────────────────────────────────────
            else if (ev === "call.hangup" || ev === "call.hungup") {
              // First thing: nothing may be spoken or listened for on this leg again.
              markCallEnded(cid);
              const cs = calls.get(cid);
              console.log(`Hangup: ${cid.slice(-8)}${cs ? ` from ${cs.callerNumber}` : ""}`);

              // ── Reminder call ended ─────────────────────────────
              // One outcome per dialled reminder, written here when no keypress decided it: the
              // customer never picked up, or listened and hung up. No retry, no voicemail.
              const rcHangup = reminderCallStates.get(cid);
              if (rcHangup) {
                if (rcHangup.outcome === "dialed") {
                  await recordReminderCall(
                    rcHangup,
                    "no_answer",
                    rcHangup.answered ? "no DTMF after the options were repeated" : "the call was never answered",
                  );
                }
                reminderCallStates.delete(cid);
              }

              // ── Owner transfer leg hung up ─────────────────────
              const tState = transferStates.get(cid);
              if (tState) {
                if (!tState.answered) {
                  // Owner never picked up. Record it before the owner alert goes out.
                  await recordTransferEvent({
                    organizationId: tState.orgId,
                    callerNumber: tState.callerNumber,
                    targetNumber: tState.ownerPhone,
                    outcome: "missed",
                    language: tState.language,
                    source: tState.source,
                  });
                  // Owner missed — text owner to call the caller back
                  await deliverOwnerNotification({
                    orgId: tState.orgId,
                    smsFrom: tState.businessNumber,
                    smsTo: tState.ownerPhone,
                    smsText: tState.language === "es"
                      ? `Un llamador (${tState.callerNumber}) pidio hablar con usted y no atendio la transferencia. Por favor devuelva la llamada.`
                      : `A caller (${tState.callerNumber}) asked to speak with you and you missed the transfer. Call them back.`,
                    smsKind: "owner_alert",
                    emailSubject: tState.language === "es"
                      ? `Llamada perdida de un cliente que queria hablar con usted: ${tState.callerNumber}`
                      : `Missed transfer: a caller wanted to speak with you (${tState.callerNumber})`,
                    emailBody: [
                      tState.language === "es"
                        ? `Un llamador (${tState.callerNumber}) pidio hablar con usted y no atendio la transferencia. Por favor devuelva la llamada.`
                        : `A caller (${tState.callerNumber}) asked to speak with you and you missed the transfer. Call them back.`,
                      "",
                      `${tState.language === "es" ? "Abrir su panel" : "Open your dashboard"}: ${DASHBOARD_NOTIFY_URL}`,
                    ].join("\n"),
                    emailKind: "transfer_alert",
                  });
                  const inbound = calls.get(tState.inboundCid);
                  if (inbound) {
                    inbound.transferring = false;
                    inbound.transferred = false;
                    await speakOnly(tState.inboundCid, tState.language === "es"
                      ? "No hay nadie disponible en este momento. Le pediremos que lo llamen pronto."
                      : "No one is available right now. We'll have them call you back shortly.", tState.language);
                    pendingHangups.add(tState.inboundCid);
                  } else {
                    // A missed-call callback leg is not in `calls` (only press 1 puts it there), so
                    // tell that caller too instead of leaving them on a silent line.
                    const cbLeg = callbackStates.get(tState.inboundCid);
                    if (cbLeg) {
                      cbLeg.pressed = true;
                      await speakOnly(tState.inboundCid, tState.language === "es"
                        ? "No hay nadie disponible en este momento. Le pediremos que lo llamen pronto."
                        : "No one is available right now. We'll have them call you back shortly.", tState.language);
                      pendingHangups.add(tState.inboundCid);
                    } else {
                      // The same again for option 3 pressed from INSIDE a 24h reminder call: that
                      // leg lives in reminderCallStates, so neither branch above found it and the
                      // reminded customer heard "Transferring now. Please hold.", the owner's phone
                      // rang out, and then nothing at all — a silent line that was never hung up.
                      const rcLeg = reminderCallStates.get(tState.inboundCid);
                      if (rcLeg) {
                        await speakOnly(tState.inboundCid, tState.language === "es"
                          ? "No hay nadie disponible en este momento. Le pediremos que lo llamen pronto."
                          : "No one is available right now. We'll have them call you back shortly.", tState.language);
                        pendingHangups.add(tState.inboundCid);
                      }
                    }
                  }
                } else {
                  // Owner hung up after talking — end the caller leg too
                  await cmd(tState.inboundCid, "hangup");
                }
                transferStates.delete(cid);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // ── Caller leg hung up while a transfer was in flight → end the owner leg ──
              for (const [ownerLegCid, st] of transferStates) {
                if (st.inboundCid === cid) {
                  await cmd(ownerLegCid, "hangup");
                  transferStates.delete(ownerLegCid);
                  break;
                }
              }

              // Forget any in-progress recording (Telnyx stops the audio on hang-up itself).
              forgetVoicemailRecording(cid);

              // Clean up callback state if it was a callback call
              if (callbackStates.has(cid)) {
                const cbState = callbackStates.get(cid);
                // Only a transfer still promises "someone will reach out": a booking sends its own
                // confirmation and an opt-out must never be texted again.
                if (cbState && cbState.outcome === "transfer" && cbState.callerNumber && cbState.businessNumber && (await smsEnabledForOrg(cbState.orgId))) {
                  // Send confirmation SMS (opt-in only)
                  await sendSms(smsSenderForOrg(cbState.businessNumber), cbState.callerNumber,
                    cbState.language === "es"
                      ? `Hola, gracias por su interés. Alguien de ${cbState.orgName} se va a comunicar con usted pronto.`
                      : `Hi, thanks for your interest. Someone from ${cbState.orgName} will reach out shortly.`, "callback");
                }
                callbackStates.delete(cid);
                calls.delete(cid);
                return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
              }

              // Save caller history to database
              if (cs && cs.orgId) {
                await saveCallerHistory(cs);

                // Transferred calls were handled by the owner — skip AI summary/notifications
                if (cs.transferred) {
                  calls.delete(cid);
                  pendingHangups.delete(cid);
                  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
                }

                // Generate AI transcript and send notifications
                const transcript = await generateCallTranscript(cs);
                const summary = buildCallSummary(cs, transcript);
                const outcome = cs.appointmentBooked ? "Appointment booked" : cs.requestedCallback ? "Requested owner callback" : cs.appointmentIntent ? "Appointment interest" : "General inquiry";

                // Owner notification: email always, text only if this business opted in.
                // A missed call gets its own subject so the owner sees it in the inbox list
                // without opening the message — the body is the same bilingual summary.
                const missedCall = !cs.answered && cs.dtmfHistory.length === 0;
                const notifyRes = await deliverOwnerNotification({
                  orgId: cs.orgId,
                  smsFrom: cs.toNumber,
                  smsText: summary,
                  smsKind: "summary",
                  emailSubject: callEmailSubject(cs, missedCall),
                  emailBody: callEmailBody(cs, summary),
                  emailKind: missedCall ? "missed_call" : "summary",
                });
                console.log(
                  `[Notify] ${missedCall ? "missed call" : "call"} ${cs.callerNumber} (${outcome}): ` +
                  `email ${notifyRes.emailed ? "sent" : "NOT sent"}` +
                  `${notifyRes.smsAttempted ? `, text ${notifyRes.smsOk ? "accepted" : "failed"}` : ", texting off"}`,
                );

                // ── Missed call auto-callback ────────────────────
                // Check: not answered, no DTMF interaction, not already sent callback, has caller number
                if (!cs.answered && cs.dtmfHistory.length === 0 && !cs.callbackSent && cs.callerNumber && cs.orgId) {
                  cs.callbackSent = true;
                  scheduleCallback(cs);
                  console.log(`[Missed Call] Scheduling callback to ${cs.callerNumber}`);
                }

                // If caller had appointment intent but no appt booked, schedule 15-min follow-up SMS
                if (cs.appointmentIntent && !cs.appointmentBooked) {
                  const toNumber = cs.toNumber;
                  const callerNumber = cs.callerNumber;
                  const orgName = cs.orgName || "our team";
                  const lang = cs.language || "en";
                  const followUp = lang === "es"
                    ? `Hola, somos ${orgName}. Recibimos su llamada sobre una cita pero no pudimos completar la reserva. ¿Desea que lo contactemos para agendar? Responda SI y lo llamamos pronto.`
                    : `Hi, this is ${orgName}. You called about booking an appointment and we could not finish it. Want us to call back to schedule? Reply YES.`;
                  const followUpOrgId = cs.orgId;
                  setTimeout(async () => {
                    if (!(await smsEnabledForOrg(followUpOrgId))) {
                      console.log(`[Follow-up] texting off for this business — follow-up to ${callerNumber} skipped`);
                      return;
                    }
                    await sendSms(smsSenderForOrg(toNumber), callerNumber, followUp, "followup");
                  }, 15 * 60 * 1000); // 15 minutes
                  console.log(`[Follow-up] Scheduled 15-min SMS to ${callerNumber} for missed appointment (${lang})`);
                }
              }

              // Clean up
              calls.delete(cid);
              pendingHangups.delete(cid);
            }

            return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }

        // SMS — Telnyx Messaging
// ── Voice Incoming API (TwiML webhook) ─────────────────────
        if (pathname === "/api/voice/incoming" && req.method === "POST") {
          try {
            const body = await req.text();
            const params = new URLSearchParams(body);
            const callSid = params.get("CallSid") || "unknown";
            const from = params.get("From") || "unknown";
            const to = params.get("To") || "unknown";
            console.log(`[Voice Incoming] CallSid: ${callSid}, From: ${from}, To: ${to}`);

            // Look up org by phone number for dynamic greeting
            let companyName = "ReceptionAI";
            const dbUrl = process.env.DATABASE_URL;
            if (dbUrl) {
              try {
                const sql = neon(dbUrl);
                const orgRow = await sql`
                  SELECT o.name FROM organizations o
                  JOIN phone_numbers pn ON pn.organization_id = o.id
                  WHERE pn.phone_number = ${to} AND pn.is_active = true LIMIT 1
                `;
                if (orgRow[0]) companyName = orgRow[0].name;
              } catch {}
            }

            const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="dtmf" numDigits="1" timeout="10" action="/api/voice/incoming/gather">
    <Say voice="Polly.Joanna-Neural">Hello! Welcome to ${companyName}. Press 1 to book an appointment, press 2 for business hours, or press 0 to leave a message.</Say>
  </Gather>
  <Say voice="Polly.Joanna-Neural">Sorry, we did not receive your selection. Goodbye!</Say>
</Response>`;

            return new Response(twiml, {
              status: 200,
              headers: { "Content-Type": "text/xml" },
            });
          } catch (err) {
            console.error("[Voice Incoming]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Voice webhook error" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        if (pathname === "/api/telnyx/sms" && req.method === "POST") {
          try {
            const p = await req.json();

            // Telnyx posts TWO kinds of event here: inbound messages (message.received)
            // and delivery reports for messages WE sent (message.sent / message.finalized).
            // A delivery report carries payload.id — the id we stored from the send
            // response — plus payload.to[0].status and errors[].
            const eventType = String(p?.data?.event_type || "");
            const evPayload = p?.data?.payload || {};
            const isDeliveryReport = eventType !== "message.received" && (
              eventType === "message.sent" ||
              eventType === "message.finalized" ||
              eventType === "message.delivery_update" ||
              (!!evPayload?.id && Array.isArray(evPayload?.to) && String(evPayload?.direction || "").toLowerCase().startsWith("outbound"))
            );
            if (isDeliveryReport && typeof evPayload?.id === "string" && evPayload.id) {
              const rawStatus = String(evPayload?.to?.[0]?.status || evPayload?.status || "");
              const errs = Array.isArray(evPayload?.errors) ? evPayload.errors : [];
              const errCode = errs[0]?.code !== undefined && errs[0]?.code !== null ? String(errs[0].code) : null;
              const errDetail = errs[0]?.detail || errs[0]?.title || null;
              const mapped = mapTelnyxDeliveryStatus(rawStatus, eventType, errCode);
              await applySmsDeliveryUpdate(evPayload.id, mapped, mapped === "failed" ? errCode : null, eventType);
              if (mapped === "failed") {
                await maybeAlertSmsFailure({
                  errorCode: errCode,
                  errorMessage: errDetail ? String(errDetail).slice(0, 200) : null,
                  toNumber: String(evPayload?.to?.[0]?.phone_number || ""),
                  kind: "other",
                });
              }
              return new Response(JSON.stringify({ status: "ok", delivery: mapped }), {
                status: 200, headers: { "Content-Type": "application/json" },
              });
            }

            const from = p.data?.payload?.from?.phone_number || "";
            const to = p.data?.payload?.to?.[0]?.phone_number || "";
            const text = p.data?.payload?.text || "";

            console.log(`[Telnyx SMS] From: ${from}, Text: "${text.slice(0, 80)}"`);

            const ai = await aiRespond(
              `You are an AI receptionist. A caller sent this SMS: "${text}". Your number is ${to}. Reply helpfully in 1-2 sentences.`
            );
            const reply = ai || "Thanks for reaching out! A team member will reply shortly.";

            // Send reply via Telnyx Messaging API
            await fetch(`${TELNYX}/messages`, {
              method: "POST", headers: th(),
              body: JSON.stringify({
                from: to,
                to: from,
                text: reply,
                ...(TELNYX_CONNECTION_ID ? { messaging_profile_id: TELNYX_CONNECTION_ID } : {}),
              }),
            });

            return new Response(JSON.stringify({ status: "replied" }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            return new Response(JSON.stringify({ status: "error" }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── BYON: Bring Your Own Number ─────────────────────────
        if (pathname === "/api/phone-numbers/bring-your-own" && req.method === "POST") {
          try {
            const body = await req.json() as {
              phoneNumber?: string;
              organizationId?: string;
              label?: string;
            };
            const { phoneNumber, organizationId, label } = body;

            if (!phoneNumber || !organizationId) {
              return new Response(JSON.stringify({ error: "phoneNumber and organizationId required" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            // Verify the number exists in Telnyx
            const tnData = await lookupNumber(phoneNumber);
            if (!tnData) {
              return new Response(JSON.stringify({ error: "Phone number not found in Telnyx account" }),
                { status: 404, headers: { "Content-Type": "application/json" } });
            }

            // Store in database
            const dbUrl = process.env.DATABASE_URL;
            if (dbUrl) {
              const sql = neon(dbUrl);
              await sql`
                INSERT INTO phone_numbers (id, organization_id, phone_number, label, provider, telnyx_number_id, is_active, capabilities)
                VALUES (gen_random_uuid(), ${organizationId}, ${phoneNumber}, ${label || 'BYON'}, 'telnyx', ${tnData.id || null}, true, '{"voice":true,"sms":true,"mms":false}'::jsonb)
              `;
            } else {
              console.log(`[BYON] No DATABASE_URL — would store: ${phoneNumber} → org ${organizationId}`);
            }

            // Configure Telnyx webhook for this number
            if (TELNYX_CONNECTION_ID) {
              const webhookUrl = `https://${req.headers.get("host") || "localhost:3000"}/api/telnyx/voice`;
              await fetch(`${TELNYX}/phone_numbers/${tnData.id}/voice`, {
                method: "PATCH", headers: th(),
                body: JSON.stringify({
                  connection_id: TELNYX_CONNECTION_ID,
                  webhook_url: webhookUrl,
                }),
              });
            }

            return new Response(JSON.stringify({
              success: true,
              phoneNumber,
              telnyxNumberId: tnData.id,
              message: "Phone number registered. Voice and SMS webhooks configured.",
            }), { status: 201, headers: { "Content-Type": "application/json" } });

          } catch (err) {
            console.error("[BYON] Error:", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Failed to register phone number" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Schedule API ──────────────────────────────────────────────
        if (pathname === "/api/schedule" && req.method === "GET") {
          try {
            // JWT auth
            const authHeader = req.headers.get("Authorization") || "";
            const t = authHeader.replace("Bearer ", "");
            if (!t) {
              return new Response(JSON.stringify({ error: "Authentication required" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const { jwtVerify } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            let payload: any;
            try {
              const r = await jwtVerify(t, new TextEncoder().encode(secKey));
              payload = r.payload;
            } catch {
              return new Response(JSON.stringify({ error: "Invalid token" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const organizationId = payload.organizationId as string;
            if (!organizationId) {
              return new Response(JSON.stringify({ error: "No organization" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({ error: "DB not configured" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }

            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const monthParam = url.searchParams.get("month") || "";

            // Parse month or default to current
            let year: number;
            let month: number;
            if (/^\d{4}-\d{2}$/.test(monthParam)) {
              [year, month] = monthParam.split("-").map(Number);
            } else {
              const now = new Date();
              year = now.getFullYear();
              month = now.getMonth() + 1;
            }

            // Calculate month boundaries
            const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
            const endDay = new Date(year, month, 0).getDate();
            const endDate = `${year}-${String(month).padStart(2, "0")}-${String(endDay).padStart(2, "0")}`;

            const rows = await sql`
              SELECT
                a.id, a.title, a.start_time, a.end_time, a.status, a.service_type, a.notes,
                COALESCE(NULLIF(TRIM(CONCAT(c.first_name, ' ', c.last_name)), ''), c.phone, 'Unknown') as customer_name, c.phone as customer_phone, c.email as customer_email
              FROM appointments a
              LEFT JOIN contacts c ON a.contact_id = c.id
              WHERE a.organization_id = ${organizationId}
                AND a.is_demo = false
                AND DATE(a.start_time) >= ${startDate}::date
                AND DATE(a.start_time) <= ${endDate}::date
                AND a.status IN ('confirmed', 'scheduled', 'completed')
              ORDER BY a.start_time ASC
            `;

            const appointments = (rows as any[]).map((r: any) => ({
              id: r.id,
              title: r.title,
              date: new Date(r.start_time).toISOString().split("T")[0],
              time: new Date(r.start_time).toISOString().split("T")[1].substring(0, 5),
              endTime: r.end_time ? new Date(r.end_time).toISOString().split("T")[1].substring(0, 5) : null,
              status: r.status,
              service: r.service_type,
              customerName: r.customer_name,
              customerPhone: r.customer_phone,
              customerEmail: r.customer_email,
            }));

            // Build day-by-day map
            const byDay: Record<string, typeof appointments> = {};
            for (const a of appointments) {
              byDay[a.date] = byDay[a.date] || [];
              byDay[a.date].push(a);
            }

            // Count upcoming
            const upcomingRow = await sql`
              SELECT COUNT(*) as count FROM appointments
              WHERE organization_id = ${organizationId}
                AND is_demo = false
                AND start_time >= NOW()
                AND status IN ('confirmed', 'scheduled')
            `;

            return new Response(JSON.stringify({
              year, month,
              monthLabel: new Date(year, month - 1).toLocaleString("en", { month: "long", year: "numeric" }),
              appointments, byDay,
              totalInMonth: appointments.length,
              totalUpcoming: Number(upcomingRow[0]?.count || 0),
            }), { status: 200, headers: { "Content-Type": "application/json" } });

          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error("[Schedule API]", errMsg);
            return new Response(JSON.stringify({ error: "Failed to load schedule", detail: errMsg }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }
        // ── Test Call API ────────────────────────────────────────────
        if (pathname === "/api/test-call" && req.method === "POST") {
          try {
            // JWT auth
            const authHeader = req.headers.get("Authorization") || "";
            const t = authHeader.replace("Bearer ", "");
            if (!t) {
              return new Response(JSON.stringify({ error: "Authentication required" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const { jwtVerify } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            let payload: any;
            try {
              const r = await jwtVerify(t, new TextEncoder().encode(secKey));
              payload = r.payload;
            } catch {
              return new Response(JSON.stringify({ error: "Invalid token" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const organizationId = payload.organizationId as string;

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({ error: "DB not configured" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }
            const sql = neon(dbUrl);

            const telnyxApiKey = process.env.TELNYX_API_KEY;
            if (!telnyxApiKey) {
              return new Response(JSON.stringify({ success: false, error: "Telnyx not configured on server" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }

            // Get org phone number
            const phoneRow = await sql`
              SELECT phone_number, telnyx_number_id, voice_enabled
              FROM phone_numbers WHERE organization_id = ${organizationId} AND is_active = true
              ORDER BY created_at DESC LIMIT 1
            `;
            if (!phoneRow[0]) {
              return new Response(JSON.stringify({
                success: false, error: "No phone number found",
                tip: "Your organization doesn't have a phone number yet. Please provision one first.",
              }), { status: 400, headers: { "Content-Type": "application/json" } });
            }
            const orgPhone = phoneRow[0].phone_number;

            // Get owner phone to call — organizations.phone, via the shared resolver.
            // (The users table has no phone column, so the old query here always
            // threw and the test call silently rang the org's own number instead.)
            const ownerPhone = await getOwnerPhone(organizationId);
            const toNumber = ownerPhone || orgPhone;

            const proto = req.headers.get("x-forwarded-proto") || "https";
            const host = req.headers.get("host") || "localhost:3000";
            const baseUrl = proto + "://" + host;
            const connectionId = process.env.TELNYX_CONNECTION_ID;
            if (!connectionId) {
              return new Response(JSON.stringify({ success: false, error: "TELNYX_CONNECTION_ID not configured" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }

            const telRes = await fetch("https://api.telnyx.com/v2/calls", {
              method: "POST",
              headers: { Authorization: `Bearer ${telnyxApiKey}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                connection_id: connectionId, to: toNumber, from: orgPhone,
                webhook_url: `${baseUrl}/api/telnyx/voice`, caller_id_name: "ReceptionAI Test",
              }),
            });
            const telnyxResponse = (await telRes.json()) as any;
            if (!telRes.ok) {
              const errMsg = telnyxResponse?.errors?.[0]?.detail || "Telnyx API error";
              return new Response(JSON.stringify({ success: false, error: errMsg, telnyxResponse }),
                { status: 502, headers: { "Content-Type": "application/json" } });
            }

            return new Response(JSON.stringify({
              success: true,
              message: `Test call initiated to ${toNumber} from ${orgPhone}`,
              callControlId: telnyxResponse.data?.call_control_id,
              callLegId: telnyxResponse.data?.call_leg_id,
            }), { status: 200, headers: { "Content-Type": "application/json" } });

          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error("[Test Call]", errMsg);
            return new Response(JSON.stringify({ success: false, error: errMsg }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Org health API (dashboard System health page) ───────────
        // /api/health above is the PLATFORM check (database, Telnyx balance, delivery).
        // The dashboard needs org-scoped facts, and in this server these inline handlers
        // shadow src/routes/api/*.ts — which is how the page ended up calling the platform
        // endpoint and throwing on a phoneStatus it has never returned. The single
        // implementation of the org payload lives in src/lib/org-health.ts and is shared by
        // both serve.ts trees and the route handler, so the shape cannot drift again.
        if (pathname === "/api/health/org" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const payload = await buildOrgHealth(sql as any, auth.organizationId);
            return json(normalizeOrgHealth(payload));
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error("[Org Health API]", errMsg);
            return json({ error: "Health check failed", detail: errMsg }, 500);
          }
        }

// ── Health API (public, no auth) ────────────────────────────
        if (pathname === "/api/health" && req.method === "GET") {
          try {
            const dbUrl = process.env.DATABASE_URL;
            const serverStatus: any = { status: "ok", timestamp: new Date().toISOString() };

            if (!dbUrl) {
              serverStatus.database = "not configured";
            } else {
              try {
                const sql = neon(dbUrl);
                const dbCheck = await sql`SELECT 1 as ok`;
                serverStatus.database = "connected";
              } catch { serverStatus.database = "error"; }
            }

            serverStatus.telnyx = process.env.TELNYX_API_KEY ? "configured" : "not configured";
            serverStatus.stripe = process.env.STRIPE_SECRET_KEY ? "configured" : "not configured";
            serverStatus.cronSecret = process.env.CRON_SECRET ? "set" : "not set";
            // Telnyx prepaid balance — the only vendor that hard-stops a live call
            // when it hits $0. Throttled to ≤1 Telnyx call/hour; null = unknown.
            // Readable by the dashboard and any external monitor without an SMS.
            const balanceSnap = await checkTelnyxBalance("health");
            serverStatus.telnyxBalance = balanceSnap.balance;
            serverStatus.telnyxBalanceCurrency = balanceSnap.currency;
            serverStatus.telnyxBalanceCheckedAt = balanceSnap.checkedAt || null;
            // Labels match what actually matters to the owner (11-21): $42 is not
            // "low" — it is ~450 AI-minutes. "low" now means under $15 (≈160 minutes,
            // worth a glance), "urgent" under $5 (calls stop soon), "empty" at $0.
            serverStatus.telnyxBalanceStatus = balanceSnap.balance === null ? "unknown"
              : balanceSnap.balance <= 0 ? "empty"
              : balanceSnap.balance < 5 ? "urgent"
              : balanceSnap.balance < 15 ? "low" : "ok";
            if (balanceSnap.error) serverStatus.telnyxBalanceError = balanceSnap.error;

            // Outbound SMS delivery, last 24h. This is the channel that failed silently
            // for a week (Telnyx 40010, not 10DLC-registered): 36 sent, 36 failed, 0
            // delivered. Readable here so a human or a monitor sees it without an SMS.
            serverStatus.smsDelivery = await smsDeliverySnapshot();

            // Email is now the PRIMARY notification channel — the only one that reaches an
            // owner while the sending number is not 10DLC-registered. A silent mail failure
            // would mean nobody is told a call happened, so it is reported right here.
            serverStatus.email = await emailDeliverySnapshot();

            return new Response(JSON.stringify(serverStatus),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error("[Health API]", errMsg);
            return new Response(JSON.stringify({ error: "Health check failed", detail: errMsg }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }




        // ── Conversations API ────────────────────────────────────────
        if (pathname === "/api/conversations" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const limit = parseInt(url.searchParams.get("limit") || "20", 10);
            const offset = parseInt(url.searchParams.get("offset") || "0", 10);
            const rows = await sql`
              SELECT c.id, c.organization_id, c.contact_id, c.type, c.status, c.direction,
                     c.started_at, c.ended_at, c.ai_handled, c.escalated_to_human, c.subject,
                     c.created_at,
                     co.first_name, co.last_name, co.phone as contact_phone, co.email as contact_email
              FROM conversations c
              LEFT JOIN contacts co ON c.contact_id = co.id
              WHERE c.organization_id = ${organizationId}
                AND c.is_demo = false
              ORDER BY c.started_at DESC
              LIMIT ${limit} OFFSET ${offset}
            `;
            const conversations = (rows as any[]).map((r: any) => {
              const first = r.first_name || "";
              const last = r.last_name || "";
              const customerName = (first + " " + last).trim() || r.contact_phone || "Unknown";
              const startedAt = r.started_at ? new Date(r.started_at).toISOString() : null;
              const durationSec = r.started_at && r.ended_at
                ? Math.max(0, Math.round((new Date(r.ended_at).getTime() - new Date(r.started_at).getTime()) / 1000))
                : null;
              const duration = durationSec === null
                ? null
                : durationSec >= 60
                  ? `${Math.floor(durationSec / 60)}m ${durationSec % 60}s`
                  : `${durationSec}s`;
              return {
                id: r.id,
                organizationId: r.organization_id,
                customerName,
                customerPhone: r.contact_phone || null,
                customerEmail: r.contact_email || null,
                channel: r.type || "call",
                status: r.status || "completed",
                direction: r.direction || "inbound",
                summary: r.subject || null,
                duration,
                timestamp: startedAt,
                createdAt: r.created_at ? new Date(r.created_at).toISOString() : startedAt,
                startedAt,
                aiHandled: r.ai_handled,
                escalatedToHuman: r.escalated_to_human,
              };
            });
            const totalRows = await sql`SELECT COUNT(*) as count FROM conversations WHERE organization_id = ${organizationId} AND is_demo = false`;
            return json({
              conversations,
              total: Number(totalRows[0]?.count || 0),
              limit, offset,
            });
          } catch (err) {
            console.error("[Conversations API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch conversations" }, 500);
          }
        }
        // ── Missed calls (real rows written by the turn pipeline when a call ends unengaged) ──
        // GET /api/missed-calls — list for the authenticated org.
        // Keep in sync with src/routes/api/missed-calls.ts and the other serve.ts tree.
        if (pathname === "/api/missed-calls" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 1), 500);
            const rows = await sql`
              SELECT id, caller_number, caller_name, ring_duration_seconds, callback_requested,
                     callback_status, voicemail_url, voicemail_transcription, created_at
              FROM missed_calls
              WHERE organization_id = ${organizationId}
                AND is_demo = false
              ORDER BY created_at DESC
              LIMIT ${limit}
            `;
            const missedCalls = (rows as any[]).map((r: any) => ({
              id: r.id,
              callerNumber: r.caller_number || null,
              callerName: r.caller_name || null,
              ringDurationSeconds:
                r.ring_duration_seconds === null || r.ring_duration_seconds === undefined
                  ? null
                  : Number(r.ring_duration_seconds),
              callbackRequested: r.callback_requested === true,
              callbackStatus: r.callback_status || "pending",
              voicemailUrl: r.voicemail_url || null,
              voicemailTranscription: r.voicemail_transcription || null,
              createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
            }));
            return json({ missedCalls, total: missedCalls.length, limit });
          } catch (err) {
            console.error("[Missed Calls API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch missed calls" }, 500);
          }
        }
        // PATCH /api/missed-calls — set callback status for one row (org-scoped).
        if (pathname === "/api/missed-calls" && req.method === "PATCH") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const body: any = await req.json().catch(() => null);
            const id = typeof body?.id === "string" ? body.id : "";
            const callbackStatus = body?.callbackStatus;
            const allowed = ["pending", "contacted", "resolved", "declined"];
            if (!id || !allowed.includes(callbackStatus)) {
              return json({ error: "id and callbackStatus are required" }, 400);
            }
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const updated: any = await sql`
              UPDATE missed_calls SET callback_status = ${callbackStatus}::callback_status
              WHERE id = ${id} AND organization_id = ${auth.organizationId}
              RETURNING id, callback_status
            `;
            if (!updated.length) return json({ error: "Missed call not found" }, 404);
            return json({ id: updated[0].id, callbackStatus: updated[0].callback_status });
          } catch (err) {
            console.error("[Missed Calls API]", String(err).slice(0, 200));
            return json({ error: "Failed to update missed call" }, 500);
          }
        }
        // ── Test-call check (Getting Started "Test it yourself") ──
        // GET /api/test-call-check — org-scoped. Answers one question from real rows: is there
        // a call on this org, and did it book anything? A customer who has not called yet gets
        // hasCall:false, and the page says we cannot see a call — never that one happened.
        // Keep in sync with src/routes/api/test-call-check.ts and the other serve.ts tree.
        if (pathname === "/api/test-call-check" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const rows = (await sql`
              SELECT id, started_at, ended_at, status
              FROM conversations
              WHERE organization_id = ${auth.organizationId}
                AND type = 'call'
                AND is_demo = false
              ORDER BY started_at DESC
              LIMIT 1
            `) as any[];
            const call = rows[0];
            if (!call) {
              return json({ hasCall: false, startedAt: null, durationSeconds: null, booked: 0, status: null });
            }
            const bookedRows = (await sql`
              SELECT count(*)::int AS booked FROM appointments WHERE conversation_id = ${call.id}
            `) as any[];
            const started = call.started_at ? new Date(call.started_at) : null;
            const ended = call.ended_at ? new Date(call.ended_at) : null;
            const durationSeconds =
              started && ended && ended.getTime() >= started.getTime()
                ? Math.round((ended.getTime() - started.getTime()) / 1000)
                : null;
            return json({
              hasCall: true,
              startedAt: call.started_at,
              durationSeconds,
              booked: Number(bookedRows[0]?.booked || 0),
              status: call.status,
            });
          } catch (err) {
            console.error("[Test call check API]", String(err).slice(0, 200));
            return json({ error: "Failed to check calls" }, 500);
          }
        }
        // ── Call outcomes (reminder calls + transfers) ──
        // GET /api/dashboard/call-outcomes?limit=50 — org-scoped. Reminder calls are the
        // appointment_reminders rows the sweep dials (channel='voice', reminder_type='24h_call');
        // transfers are the transfer_events rows the voice server writes when it rings the owner.
        // Both come from the shared builder in src/lib/call-outcomes.ts. Real rows only: an org
        // with no calls gets empty lists and zeroed summaries, never a sample.
        if (pathname === "/api/dashboard/call-outcomes" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const payload = await buildCallOutcomes(
              sql as any,
              auth.organizationId,
              url.searchParams.get("limit")
            );
            return json(payload);
          } catch (err) {
            console.error("[Call outcomes API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch call outcomes" }, 500);
          }
        }
        // ── Analytics (real counts only — no demo arrays, no estimates) ──
        // GET /api/analytics?days=7|30|90 — org-scoped aggregates over the rows this business
        // actually has: conversations (type='call'), missed_calls and appointments. Every number
        // is a COUNT over real rows; anything the schema cannot answer is simply not returned.
        // Keep in sync with src/routes/api/analytics.ts and the other serve.ts tree.
        if (pathname === "/api/analytics" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const requestedDays = parseInt(url.searchParams.get("days") || "7", 10);
            const days = [7, 30, 90].includes(requestedDays) ? requestedDays : 7;
            const now = new Date();
            const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
            const to = now.toISOString();

            // $1 = org timezone, $2 = organization id, $3 = from, $4 = to, $5 = days (all bound, never interpolated)
            const CALL_AGG_SQL = `
              WITH day_series AS (
                -- Exactly N buckets ending today, in the organization's timezone.
                SELECT generate_series(
                  (($4::timestamptz - interval '1 second') AT TIME ZONE $1::text)::date - ($5::int - 1),
                  (($4::timestamptz - interval '1 second') AT TIME ZONE $1::text)::date,
                  interval '1 day'
                )::date AS day
              ),
              call_rows AS (
                SELECT status::text AS status,
                       COALESCE(metadata->>'outcome', '') AS outcome,
                       COALESCE(metadata->>'language', '') AS language,
                       (started_at AT TIME ZONE $1::text)::date AS day,
                       EXTRACT(hour FROM (started_at AT TIME ZONE $1::text))::int AS hour
                FROM conversations
                WHERE organization_id = $2
                  AND type = 'call'
                  AND is_demo = false
                  AND started_at >= $3::timestamptz
                  AND started_at < $4::timestamptz
              )
              SELECT
                (SELECT count(*)::int FROM call_rows) AS total,
                (SELECT count(*)::int FROM call_rows WHERE status <> 'missed') AS answered,
                (SELECT count(*)::int FROM call_rows WHERE status = 'missed') AS missed,
                (SELECT COALESCE(json_agg(x), '[]'::json) FROM (
                   SELECT status, count(*)::int AS count
                   FROM call_rows GROUP BY status ORDER BY count(*) DESC, status
                 ) x) AS statuses,
                (SELECT COALESCE(json_agg(x), '[]'::json) FROM (
                   SELECT outcome, count(*)::int AS count
                   FROM call_rows WHERE outcome <> '' GROUP BY outcome ORDER BY count(*) DESC, outcome
                 ) x) AS outcomes,
                (SELECT COALESCE(json_agg(x), '[]'::json) FROM (
                   SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
                          count(c.status)::int AS calls,
                          count(c.status) FILTER (WHERE c.status <> 'missed')::int AS answered,
                          count(c.status) FILTER (WHERE c.status = 'missed')::int AS missed
                   FROM day_series d
                   LEFT JOIN call_rows c ON c.day = d.day
                   GROUP BY d.day ORDER BY d.day
                 ) x) AS by_day,
                (SELECT COALESCE(json_agg(x), '[]'::json) FROM (
                   SELECT h.hour, count(c.status)::int AS count
                   FROM generate_series(0, 23) AS h(hour)
                   LEFT JOIN call_rows c ON c.hour = h.hour
                   GROUP BY h.hour ORDER BY h.hour
                 ) x) AS by_hour,
                (SELECT COALESCE(json_agg(x), '[]'::json) FROM (
                   SELECT language, count(*)::int AS count
                   FROM call_rows WHERE language <> '' GROUP BY language ORDER BY count(*) DESC, language
                 ) x) AS languages
            `;

            const tzRows: any[] = await sql.query(
              `SELECT timezone FROM organizations WHERE id = $1`,
              [organizationId]
            );
            let timezone = String(tzRows?.[0]?.timezone || "UTC");
            try {
              new Intl.DateTimeFormat("en-US", { timeZone: timezone });
            } catch {
              timezone = "UTC";
            }

            const callRows: any[] = await sql.query(CALL_AGG_SQL, [timezone, organizationId, from, to, days]);
            const channelRows: any[] = await sql.query(
              `SELECT type::text AS channel, count(*)::int AS count
               FROM conversations
               WHERE organization_id = $1 AND started_at >= $2::timestamptz AND started_at < $3::timestamptz
                 AND is_demo = false
               GROUP BY type ORDER BY count(*) DESC, type`,
              [organizationId, from, to]
            );
            const missedRows: any[] = await sql.query(
              `SELECT count(*)::int AS total,
                      count(*) FILTER (WHERE callback_requested)::int AS callback_requested,
                      count(*) FILTER (WHERE callback_status IN ('contacted', 'resolved'))::int AS called_back
               FROM missed_calls
               WHERE organization_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
                 AND is_demo = false`,
              [organizationId, from, to]
            );
            const appointmentRows: any[] = await sql.query(
              `SELECT status::text AS status, count(*)::int AS count,
                      count(*) FILTER (WHERE conversation_id IS NOT NULL)::int AS from_calls
               FROM appointments
               WHERE organization_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
                 AND is_demo = false
               GROUP BY status ORDER BY count(*) DESC, status`,
              [organizationId, from, to]
            );
            const upcomingRows: any[] = await sql.query(
              `SELECT count(*)::int AS upcoming
               FROM appointments
               WHERE organization_id = $1 AND status IN ('scheduled', 'confirmed') AND start_time >= now()
                 AND is_demo = false`,
              [organizationId]
            );

            const asArr = (v: any): any[] => {
              if (Array.isArray(v)) return v;
              if (typeof v === "string") {
                try {
                  const p = JSON.parse(v);
                  return Array.isArray(p) ? p : [];
                } catch {
                  return [];
                }
              }
              return [];
            };
            const n = (v: any): number => {
              const x = Number(v);
              return Number.isFinite(x) ? x : 0;
            };

            const c: any = callRows?.[0] || {};
            const total = n(c.total);
            const answered = n(c.answered);
            const apptRows: any[] = appointmentRows || [];
            const apptTotal = apptRows.reduce((s: number, r: any) => s + n(r.count), 0);
            const apptFromCalls = apptRows.reduce((s: number, r: any) => s + n(r.from_calls), 0);

            const statuses = asArr(c.statuses).map((r: any) => ({ status: String(r.status), count: n(r.count) }));
            const outcomes = asArr(c.outcomes).map((r: any) => ({ outcome: String(r.outcome), count: n(r.count) }));
            const callsByDay = asArr(c.by_day).map((r: any) => ({
              date: String(r.date),
              calls: n(r.calls),
              answered: n(r.answered),
              missed: n(r.missed),
            }));
            const channels = (channelRows || []).map((r: any) => ({ channel: String(r.channel), count: n(r.count) }));

            return json({
              range: { days, from, to, timezone },
              calls: {
                total,
                answered,
                missed: n(c.missed),
                answerRate: total > 0 ? Math.round((answered / total) * 100) : null,
              },
              statuses,
              outcomes,
              callsByDay,
              callsByHour: asArr(c.by_hour).map((r: any) => ({ hour: n(r.hour), count: n(r.count) })),
              channels,
              languages: asArr(c.languages).map((r: any) => ({ language: String(r.language), count: n(r.count) })),
              missedCalls: {
                total: n(missedRows?.[0]?.total),
                callbackRequested: n(missedRows?.[0]?.callback_requested),
                calledBack: n(missedRows?.[0]?.called_back),
              },
              appointments: {
                total: apptTotal,
                byStatus: apptRows.map((r: any) => ({ status: String(r.status), count: n(r.count) })),
                fromCalls: apptFromCalls,
                upcoming: n(upcomingRows?.[0]?.upcoming),
              },
              hasData: total > 0 || n(missedRows?.[0]?.total) > 0 || apptTotal > 0 || channels.length > 0,
            });
          } catch (err) {
            console.error("[Analytics API]", String(err).slice(0, 200));
            return json({ error: "Failed to load analytics" }, 500);
          }
        }

        // ── Team (real user accounts; there is no invented member list) ──
        // GET /api/users — list team members for the authenticated org.
        // Keep in sync with src/routes/api/users.ts and the other serve.ts tree.
        if (pathname === "/api/users" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const rows = await sql`
              SELECT id, name, email, role, avatar_url, is_active, last_login_at, created_at
              FROM users
              WHERE organization_id = ${organizationId}
              ORDER BY created_at DESC
            `;
            const users = (rows as any[]).map((r: any) => ({
              id: r.id,
              name: r.name || null,
              email: r.email || null,
              role: r.role || null,
              avatarUrl: r.avatar_url || null,
              isActive: r.is_active === "1" || r.is_active === true,
              lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
              createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
            }));
            return json({ users, total: users.length });
          } catch (err) {
            console.error("[Users API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch team members" }, 500);
          }
        }
        // ── Recording playback ────────────────────────────────────────────────
        // GET /api/recordings/audio?id=…&exp=…&sig=… — turns a stored voicemail into a playable
        // url. The webhook recording URL Telnyx sends expires, so the durable handle is the
        // recording id (recordings.twilio_recording_sid): it is exchanged for a fresh download
        // URL each time the owner presses play. If Telnyx cannot be asked, the URL delivered at
        // call time is used as-is. Keep in sync with src/routes/api/recordings.ts and the other
        // serve.ts tree.
        if (pathname === "/api/recordings/audio" && req.method === "GET") {
          try {
            const url = new URL(req.url);
            const recordingId = url.searchParams.get("id") || "";
            const exp = parseInt(url.searchParams.get("exp") || "0", 10) || 0;
            const sig = url.searchParams.get("sig") || "";
            if (!recordingId || !exp || !sig) return json({ error: "id, exp and sig are required" }, 400);
            if (Math.floor(Date.now() / 1000) > exp) {
              return json({ error: "This recording link expired — reload the Recordings page." }, 410);
            }
            if (!verifyRecordingAudioSig(recordingId, exp, sig)) {
              return json({ error: "Invalid recording link" }, 403);
            }
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const rows = await sql`
              SELECT id, recording_url, twilio_recording_sid
              FROM recordings WHERE id = ${recordingId} LIMIT 1
            `;
            const rec = rows[0] as any;
            if (!rec) return json({ error: "Recording not found" }, 404);
            let target: string | null = null;
            if (rec.twilio_recording_sid && process.env.TELNYX_API_KEY) {
              try {
                const res = await fetch(
                  `${TELNYX}/recordings/${encodeURIComponent(rec.twilio_recording_sid)}`,
                  { headers: th() }
                );
                if (res.ok) {
                  const body = await res.json() as any;
                  const urls = body?.data?.download_urls || {};
                  target = urls.mp3 || urls.wav || null;
                } else {
                  console.warn(`[Recordings] Telnyx download-url lookup failed (${res.status})`);
                }
              } catch (err) {
                console.warn("[Recordings] Telnyx download-url lookup error:", String(err).slice(0, 120));
              }
            }
            if (!target) target = rec.recording_url || null;
            if (!target) return json({ error: "No audio is stored for this recording." }, 404);
            // Redirect rather than proxy: the browser streams straight from Telnyx.
            return new Response(null, {
              status: 302,
              headers: { Location: target, "Cache-Control": "no-store" },
            });
          } catch (err) {
            console.error("[Recordings audio]", String(err).slice(0, 200));
            return json({ error: "Failed to resolve recording audio" }, 500);
          }
        }
        // ── Recordings (voicemail audio is stored against the answer-time conversation) ──
        // GET /api/recordings — list call recordings for the authenticated org.
        // Keep in sync with src/routes/api/recordings.ts and the other serve.ts tree.
        if (pathname === "/api/recordings" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 1), 500);
            const rows = await sql`
              SELECT r.id, r.conversation_id, r.recording_url, r.duration_seconds,
                     r.transcription_text, r.transcription_status, r.created_at,
                     r.twilio_recording_sid,
                     c.first_name AS contact_first_name, c.last_name AS contact_last_name,
                     c.phone AS contact_phone
              FROM recordings r
              LEFT JOIN conversations cv ON cv.id = r.conversation_id
              LEFT JOIN contacts c ON c.id = cv.contact_id
              WHERE r.organization_id = ${organizationId}
                AND COALESCE(cv.is_demo, false) = false
              ORDER BY r.created_at DESC
              LIMIT ${limit}
            `;
            const recordings = (rows as any[]).map((r: any) => {
              const name = [r.contact_first_name, r.contact_last_name].filter(Boolean).join(" ").trim();
              return {
                id: r.id,
                conversationId: r.conversation_id || null,
                callerName: name || null,
                callerNumber: r.contact_phone || null,
                // Playable only when audio is really stored. The link is our own signed
                // endpoint (see /api/recordings/audio): the raw Telnyx URL expires.
                recordingUrl: r.twilio_recording_sid || r.recording_url ? recordingAudioPath(r.id) : null,
                audioAvailable: !!(r.twilio_recording_sid || r.recording_url),
                durationSeconds:
                  r.duration_seconds === null || r.duration_seconds === undefined
                    ? null
                    : Number(r.duration_seconds),
                transcriptionText: r.transcription_text || null,
                transcriptionStatus: r.transcription_status || null,
                createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
              };
            });
            return json({ recordings, total: recordings.length, limit });
          } catch (err) {
            console.error("[Recordings API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch recordings" }, 500);
          }
        }
        // ── Follow-up campaigns (the engine is not built yet — no invented stats) ──
        // GET /api/follow-up-campaigns — list campaigns for the authenticated org.
        // Keep in sync with src/routes/api/follow-up-campaigns.ts and the other serve.ts tree.
        if (pathname === "/api/follow-up-campaigns" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const rows = await sql`
              SELECT id, name, description, trigger_event, delay_minutes, max_attempts,
                     interval_minutes, channels, language, is_active, created_at
              FROM follow_up_campaigns
              WHERE organization_id = ${organizationId}
              ORDER BY created_at DESC
            `;
            const campaigns = (rows as any[]).map((r: any) => ({
              id: r.id,
              name: r.name || null,
              description: r.description || null,
              triggerEvent: r.trigger_event || null,
              delayMinutes:
                r.delay_minutes === null || r.delay_minutes === undefined ? null : Number(r.delay_minutes),
              maxAttempts:
                r.max_attempts === null || r.max_attempts === undefined ? null : Number(r.max_attempts),
              intervalMinutes:
                r.interval_minutes === null || r.interval_minutes === undefined
                  ? null
                  : Number(r.interval_minutes),
              channels: Array.isArray(r.channels)
                ? r.channels.filter((c: unknown) => typeof c === "string")
                : [],
              language: r.language || null,
              isActive: r.is_active === true,
              createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
            }));
            return json({ campaigns, total: campaigns.length });
          } catch (err) {
            console.error("[Follow-Up Campaigns API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch campaigns" }, 500);
          }
        }
        if (pathname === "/api/conversations" && req.method === "POST") {
          try {
            const authHeader = req.headers.get("Authorization") || "";
            const t = authHeader.replace("Bearer ", "");
            if (!t) {
              return new Response(JSON.stringify({ error: "Authentication required" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const { jwtVerify } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            let payload: any;
            try { const r = await jwtVerify(t, new TextEncoder().encode(secKey)); payload = r.payload; }
            catch { return new Response(JSON.stringify({ error: "Invalid token" }), { status: 401, headers: { "Content-Type": "application/json" } }); }
            const organizationId = payload.organizationId as string;

            const body = await req.json() as { conversationId?: string; message?: string; humanName?: string };
            const { conversationId, message, humanName } = body;
            if (!conversationId || !message) {
              return new Response(JSON.stringify({ error: "conversationId and message are required" }), { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return new Response(JSON.stringify({ error: "DB not configured" }), { status: 500, headers: { "Content-Type": "application/json" } });
            const sql = neon(dbUrl);

            // Verify conversation belongs to org
            const conv = await sql`SELECT id FROM conversations WHERE id = ${conversationId} AND organization_id = ${organizationId} LIMIT 1`;
            if (!conv[0]) {
              return new Response(JSON.stringify({ error: "Conversation not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
            }

            // Insert human reply
            await sql`
              INSERT INTO messages (id, conversation_id, organization_id, role, content, content_type)
              VALUES (${crypto.randomUUID()}, ${conversationId}, ${organizationId}, 'agent',
                      ${`[Human agent${humanName ? ` ${humanName}` : ""}]: ${message}`}, 'text')
            `;

            return new Response(JSON.stringify({ success: true, conversationId }), { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Conversations POST]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Failed to process message" }), { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Appointments API ──────────────────────────────────────────
        if (pathname === "/api/appointments" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const status = url.searchParams.get("status") || "";
            const start = url.searchParams.get("start") || "";
            const end = url.searchParams.get("end") || "";
            const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 500);
            // Build the WHERE clause conditionally so empty-string filters are
            // never cast (''::timestamptz throws NeonDbError). Values stay bound.
            const conditions: string[] = ["a.organization_id = $1", "a.is_demo = false"];
            const params: any[] = [organizationId];
            if (status) { params.push(status); conditions.push(`a.status::text = $${params.length}`); }
            if (start) { params.push(start); conditions.push(`a.start_time >= $${params.length}::timestamptz`); }
            if (end) { params.push(end); conditions.push(`a.start_time <= $${params.length}::timestamptz`); }
            const rows = await sql.query(
              `SELECT a.id, a.organization_id, a.contact_id, a.title, a.description,
                      a.start_time, a.end_time, a.status, a.service_type, a.staff_assigned_id,
                      a.location, a.notes, a.created_at, a.updated_at,
                      co.first_name, co.last_name, co.phone as contact_phone, co.email as contact_email
               FROM appointments a
               LEFT JOIN contacts co ON a.contact_id = co.id
               WHERE ${conditions.join(" AND ")}
               ORDER BY a.start_time DESC
               LIMIT $${params.length + 1}`,
              [...params, limit]
            );
            const appointments = (rows as any[]).map((r: any) => ({
              id: r.id,
              organizationId: r.organization_id,
              contactId: r.contact_id,
              title: r.title,
              description: r.description,
              startTime: r.start_time ? new Date(r.start_time).toISOString() : null,
              endTime: r.end_time ? new Date(r.end_time).toISOString() : null,
              status: r.status,
              serviceType: r.service_type,
              staffAssignedId: r.staff_assigned_id,
              location: r.location,
              notes: r.notes,
              customerName: [r.first_name, r.last_name].filter(Boolean).join(" ").trim() || null,
              customerPhone: r.contact_phone || null,
              customerEmail: r.contact_email || null,
              createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
              updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
            }));
            const total = await sql`SELECT COUNT(*) as count FROM appointments WHERE organization_id = ${organizationId} AND is_demo = false`;
            return json({ appointments, total: Number(total[0]?.count || 0), limit });
          } catch (err) {
            console.error("[Appointments API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch appointments" }, 500);
          }
        }
        // ── Settings API ─────────────────────────────────────────────
        // ── Texting add-on request ($10/month) ─────────────────────────
        // Records a REQUEST and nothing else. Texting is off until the mobile carriers
        // verify the number (our toll-free filing was rejected 2026-11-16), so this
        // handler never flips sms_enabled and never bills: it writes one row per org
        // (repeat requests update it, consent wording stored verbatim as the evidence we
        // file) and emails the team to file the verification. The UI says "we'll confirm
        // by email before billing starts" — that is exactly what this does.
        if (pathname === "/api/texting-request" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const body = (await req.json().catch(() => ({}))) as Record<string, any>;
            const phone = String(body.phone || "").trim();
            if (body.consent !== true) {
              return json({ error: "Consent is required before we can file the verification." }, 400);
            }
            if (phone.replace(/\D/g, "").length < 10) {
              return json({ error: "Enter a mobile number we can text." }, 400);
            }
            const sql = neon(dbUrl);
            // Works before the 0011 migration is applied by hand (same pattern as
            // sms_deliveries / email_deliveries).
            await sql`CREATE TABLE IF NOT EXISTS texting_requests (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              organization_id uuid NOT NULL,
              phone text,
              consent_text text,
              consent_at timestamptz,
              status text NOT NULL DEFAULT 'requested',
              created_at timestamptz NOT NULL DEFAULT now()
            )`;
            await sql`CREATE UNIQUE INDEX IF NOT EXISTS texting_requests_org_idx ON texting_requests (organization_id)`;
            const saved = await sql`
              INSERT INTO texting_requests (organization_id, phone, consent_text, consent_at, status)
              VALUES (${organizationId}, ${phone}, ${TEXTING_CONSENT_TEXT}, now(), 'requested')
              ON CONFLICT (organization_id) DO UPDATE
                SET phone = EXCLUDED.phone,
                    consent_text = EXCLUDED.consent_text,
                    consent_at = EXCLUDED.consent_at,
                    status = 'requested'
              RETURNING id, status
            `;
            // Tell the team to file it. A mail failure must never lose the request — the
            // row above is the record — so the result is only reported, never thrown.
            let notified = false;
            try {
              const orgRows = await sql`SELECT name, email FROM organizations WHERE id = ${organizationId} LIMIT 1`;
              const org = (orgRows[0] || {}) as any;
              notified = await emailPlatformAlert(
                `Texting request: ${org.name || "a business"} — $10/month`,
                [
                  "A customer asked for text alerts. File the carrier verification for their number.",
                  "",
                  `Business: ${org.name || "(no name)"}`,
                  `Organization id: ${organizationId}`,
                  `Owner email: ${org.email || "(none on the organization record)"}`,
                  `Mobile number for text alerts: ${phone}`,
                  `Request id: ${(saved[0] as any)?.id || "(unknown)"}`,
                  "",
                  "Consent recorded verbatim:",
                  TEXTING_CONSENT_TEXT,
                  "",
                  "Nothing is billed yet — confirm by email with the customer before charging $10/month.",
                ].join("\n"),
                "texting_request",
              );
            } catch (mailErr) {
              console.warn("[Texting] request saved but the team email failed:", String(mailErr).slice(0, 140));
            }
            return json({ ok: true, status: "requested", notified });
          } catch (err) {
            console.error("[Texting API]", String(err).slice(0, 200));
            return json({ error: "Could not save your request" }, 500);
          }
        }
        // ── Calendar connection request (Google Calendar / Outlook) ────────────
        // POST /api/calendar-request — auth required, org-scoped. Body: {provider?, note?}
        // GET  /api/calendar-request — this org's own requests, newest first.
        // Two-way Google/Outlook sync does not exist yet and the business holds no Google OAuth
        // client or Microsoft Entra app, so there is no install link to give anyone. This records
        // the REQUEST and nothing else: nothing is installed, nothing is charged, and the page
        // promises only an email when self-install opens. One row per org and provider — a second
        // request updates it rather than duplicating. Keep in sync with
        // src/routes/api/calendar-request.ts and the other serve.ts tree.
        if (pathname === "/api/calendar-request" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const body = (await req.json().catch(() => ({}))) as Record<string, any>;
            const provider = ["google", "outlook", "both"].includes(String(body.provider || ""))
              ? String(body.provider)
              : "both";
            const note = String(body.note ?? "").trim().slice(0, 1000) || null;
            const sql = neon(dbUrl);
            // Works before the 0016 migration is applied by hand (same pattern as
            // texting_requests / support_tickets).
            await sql`CREATE TABLE IF NOT EXISTS calendar_requests (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              organization_id uuid NOT NULL,
              requested_by_user_id uuid NULL,
              requested_by_email text NULL,
              provider text NOT NULL DEFAULT 'both',
              note text NULL,
              status text NOT NULL DEFAULT 'requested',
              created_at timestamptz NOT NULL DEFAULT NOW(),
              updated_at timestamptz NOT NULL DEFAULT NOW()
            )`;
            await sql`CREATE UNIQUE INDEX IF NOT EXISTS calendar_requests_org_provider_idx
              ON calendar_requests (organization_id, provider)`;
            const orgRows = await sql`
              SELECT o.name, o.email, p.display_name AS plan_name
              FROM organizations o
              LEFT JOIN subscriptions s ON s.organization_id = o.id
              LEFT JOIN subscription_plans p ON p.id = s.plan_id
              WHERE o.id = ${organizationId}
              ORDER BY s.created_at DESC
              LIMIT 1`;
            const org = (orgRows[0] || {}) as any;
            const requesterRows = await sql`SELECT email FROM users WHERE id = ${auth.userId || null} LIMIT 1`;
            const requesterEmail = ((requesterRows[0] as any)?.email as string) || null;
            const saved = await sql`
              INSERT INTO calendar_requests
                (organization_id, requested_by_user_id, requested_by_email, provider, note, status)
              VALUES
                (${organizationId}, ${auth.userId || null}, ${requesterEmail}, ${provider}, ${note}, 'requested')
              ON CONFLICT (organization_id, provider) DO UPDATE
                SET note = EXCLUDED.note,
                    requested_by_user_id = EXCLUDED.requested_by_user_id,
                    requested_by_email = EXCLUDED.requested_by_email,
                    status = 'requested',
                    updated_at = NOW()
              RETURNING id, provider, note, status, created_at, updated_at`;
            const row = (saved[0] || {}) as any;
            // The row above is the record. A mail failure is logged and reported, never a reason
            // to lose a request the customer can already see on the page.
            let teamNotified = false;
            try {
              const apptRows = await sql`SELECT COUNT(*)::int AS n FROM appointments WHERE organization_id = ${organizationId}`;
              const appointmentCount = Number(((apptRows[0] as any)?.n ?? 0) || 0);
              const businessName = org.name || "a business";
              teamNotified = await deliverEmail(
                SUPPORT_INBOX,
                `[ReceptionAI] calendar connection requested — ${businessName}`,
                [
                  "A customer asked for a Google Calendar / Outlook connection.",
                  "",
                  `Business: ${businessName}`,
                  `Organization id: ${organizationId}`,
                  `Plan: ${org.plan_name || "(no subscription)"}`,
                  `Requested by: ${requesterEmail || "(no user email on the record)"}`,
                  `Provider: ${provider}`,
                  `Appointments already booked on this org: ${appointmentCount}`,
                  "",
                  "--- Note from the customer (verbatim) ---",
                  note || "(none)",
                  "--- end of note ---",
                  "",
                  requesterEmail
                    ? `Reply to this email to answer ${requesterEmail} directly.`
                    : "No customer email on the record — answer from the dashboard.",
                ].join("\n"),
                "calendar_request",
                organizationId,
                requesterEmail || undefined,
              );
              if (!teamNotified) {
                console.error(`[Calendar request] ${organizationId} saved but the team email did NOT send (SUPPORT_INBOX=${SUPPORT_INBOX})`);
              }
            } catch (mailErr) {
              console.error(`[Calendar request] ${organizationId} saved but the team email threw:`, String(mailErr).slice(0, 160));
            }
            return json({
              ok: true,
              request: {
                id: String(row.id || ""),
                provider: String(row.provider || provider),
                note: row.note ? String(row.note) : null,
                status: String(row.status || "requested"),
                createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
                updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
              },
              teamNotified,
            });
          } catch (err) {
            console.error("[Calendar request API]", String(err).slice(0, 200));
            return json({ error: "Could not save your request" }, 500);
          }
        }
        if (pathname === "/api/calendar-request" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            await sql`CREATE TABLE IF NOT EXISTS calendar_requests (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              organization_id uuid NOT NULL,
              requested_by_user_id uuid NULL,
              requested_by_email text NULL,
              provider text NOT NULL DEFAULT 'both',
              note text NULL,
              status text NOT NULL DEFAULT 'requested',
              created_at timestamptz NOT NULL DEFAULT NOW(),
              updated_at timestamptz NOT NULL DEFAULT NOW()
            )`;
            await sql`CREATE UNIQUE INDEX IF NOT EXISTS calendar_requests_org_provider_idx
              ON calendar_requests (organization_id, provider)`;
            // organization_id is in the WHERE clause, so another business's request can never
            // come back through this endpoint.
            const rows = await sql`
              SELECT id, provider, note, status, requested_by_email, created_at, updated_at
              FROM calendar_requests
              WHERE organization_id = ${organizationId}
              ORDER BY updated_at DESC`;
            return json({
              requests: (rows as any[]).map((r) => ({
                id: String(r.id),
                provider: String(r.provider || "both"),
                note: r.note ? String(r.note) : null,
                status: String(r.status || "requested"),
                requestedByEmail: r.requested_by_email ? String(r.requested_by_email) : null,
                createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
                updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
              })),
            });
          } catch (err) {
            console.error("[Calendar request API] GET", String(err).slice(0, 200));
            return json({ requests: [] });
          }
        }
        // ── Support tickets — a customer reports a problem, the team gets the context ──
        // POST /api/support/tickets — auth required, org-scoped. Body:
        //   {category, severity, subject, message, page}
        // GET  /api/support/tickets — this org's own tickets, newest first.
        // Keep in sync with src/routes/api/support/tickets.ts and the other serve.ts tree.
        if (pathname === "/api/support/tickets" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const body = (await req.json().catch(() => ({}))) as Record<string, any>;
            const category = SUPPORT_CATEGORIES.includes(String(body.category || ""))
              ? String(body.category)
              : "other";
            const severity = SUPPORT_SEVERITIES.includes(String(body.severity || ""))
              ? String(body.severity)
              : "normal";
            const subject = String(body.subject || "").trim();
            const message = String(body.message || "").trim();
            const page = String(body.page || "").slice(0, 300);
            if (subject.length < 3 || subject.length > 120) {
              return json({ error: "Add a subject between 3 and 120 characters." }, 400);
            }
            if (message.length < 10 || message.length > 4000) {
              return json({ error: "Tell us what happened in 10 to 4000 characters." }, 400);
            }
            const sql = neon(dbUrl);
            if (!(await ensureSupportTicketsSchema(sql))) {
              return json({ error: "Could not save your report" }, 500);
            }
            const context = await buildSupportTicketContext(sql, {
              organizationId,
              userId: auth.userId,
              page,
              userAgent: req.headers.get("user-agent") || "",
            });
            const openedByEmail = (context.opened_by && context.opened_by.email) || null;
            const inserted = await sql`
              INSERT INTO support_tickets
                (organization_id, opened_by_user_id, opened_by_email, category, severity, subject, message, context)
              VALUES
                (${organizationId}, ${auth.userId || null}, ${openedByEmail}, ${category}, ${severity},
                 ${subject}, ${message}, ${JSON.stringify(context)}::jsonb)
              RETURNING id, status, created_at
            `;
            const ticket = (inserted[0] || {}) as any;
            const ticketId = String(ticket.id || "");
            const shortId = ticketId.slice(0, 8);
            const orgName = (context.organization && context.organization.name) || "a business";
            // The team email is the point of the feature. If it fails, the ticket is still
            // stored (the row is the record) and the customer is still told it arrived.
            let teamNotified = false;
            try {
              teamNotified = await deliverEmail(
                SUPPORT_INBOX,
                `[ReceptionAI support] ${severity} · ${category} · ${orgName}`,
                [
                  "A customer reported a problem from their dashboard.",
                  "",
                  `Ticket: ${ticketId}`,
                  `Category: ${category}`,
                  `Severity: ${severity}`,
                  `Business: ${orgName}`,
                  `Opened by: ${openedByEmail || "(no user email on the record)"}`,
                  "",
                  "--- What they wrote (verbatim) ---",
                  message,
                  "--- end of report ---",
                  "",
                  openedByEmail
                    ? `Reply to this email to answer ${openedByEmail} directly.`
                    : "No customer email on the record — answer in the dashboard.",
                  "",
                  "--- Context snapshot ---",
                  renderSupportTicketContext(context),
                ].join("\n"),
                "support_ticket",
                organizationId,
                openedByEmail,
              );
              if (!teamNotified) {
                console.error(`[Support] ticket ${ticketId} stored but the team email did NOT send (SUPPORT_INBOX=${SUPPORT_INBOX})`);
              }
            } catch (mailErr) {
              console.error(`[Support] ticket ${ticketId} stored but the team email threw:`, String(mailErr).slice(0, 160));
            }
            let customerNotified = false;
            if (openedByEmail) {
              try {
                customerNotified = await deliverEmail(
                  openedByEmail,
                  `We got your report (#${shortId})`,
                  [
                    "Hi,",
                    "",
                    "We received this report from you:",
                    "",
                    subject,
                    "",
                    message,
                    "",
                    `Your report id is #${shortId}.`,
                    "",
                    "A person on our team reads every report and will reply by email. Nothing else is needed from you.",
                  ].join("\n"),
                  "support_ticket_receipt",
                  organizationId,
                );
              } catch (mailErr) {
                console.warn(`[Support] ticket ${ticketId} stored but the customer confirmation threw:`, String(mailErr).slice(0, 160));
              }
            }
            return json({
              ok: true,
              ticket: {
                id: ticketId,
                shortId,
                status: ticket.status || "open",
                createdAt: ticket.created_at ? new Date(ticket.created_at).toISOString() : null,
              },
              teamNotified,
              customerNotified,
            });
          } catch (err) {
            console.error("[Support API]", String(err).slice(0, 200));
            return json({ error: "Could not save your report" }, 500);
          }
        }
        if (pathname === "/api/support/tickets" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            if (!(await ensureSupportTicketsSchema(sql))) {
              return json({ tickets: [] });
            }
            // organization_id is in the WHERE clause, so another business's tickets can never
            // come back through this endpoint.
            const rows = await sql`
              SELECT id, category, severity, subject, message, status, opened_by_email,
                     resolution, resolved_at, team_reply, replied_at, created_at, updated_at
              FROM support_tickets
              WHERE organization_id = ${organizationId}
              ORDER BY created_at DESC
              LIMIT 50
            `;
            // One shape for GET and PATCH: the page re-renders a row from either without a reload.
            const { shapeSupportTicket } = await import("./src/lib/support-ticket-resolution");
            return json({ tickets: (rows as any[]).map(shapeSupportTicket) });
          } catch (err) {
            console.error("[Support API]", String(err).slice(0, 200));
            return json({ error: "Failed to load your reports" }, 500);
          }
        }
        // PATCH /api/support/tickets — the customer closes the loop on their own ticket.
        // Body: { id, status?, resolution?, reply?, copy? }. Auth'd and org-scoped: another
        // business's ticket is "not found", never a 403 that would confirm it exists.
        if (pathname === "/api/support/tickets" && req.method === "PATCH") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const body = (await req.json().catch(() => null)) as any;
            if (!body || typeof body !== "object") {
              return json({ error: "Send a JSON body with the ticket id." }, 400);
            }
            const id = String(body.id || "").trim();
            if (!id) return json({ error: "A ticket id is required." }, 400);
            const {
              applySupportTicketUpdate,
              isSupportStatus,
              parseTicketContext,
              shapeSupportTicket,
              SUPPORT_STATUSES,
            } = await import("./src/lib/support-ticket-resolution");
            const { buildReplyEmail, buildResolutionEmail, buildTicketCopyEmail } = await import(
              "./src/lib/support-ticket-email"
            );
            let status: any = null;
            if (body.status !== undefined && body.status !== null && String(body.status).trim() !== "") {
              if (!isSupportStatus(body.status)) {
                return json({ error: "status must be one of " + SUPPORT_STATUSES.join(", ") + "." }, 400);
              }
              status = body.status;
            }
            const resolution =
              body.resolution === undefined || body.resolution === null ? null : String(body.resolution).trim();
            if (resolution && resolution.length > 1000) {
              return json({ error: "Keep what we did to 1000 characters." }, 400);
            }
            const reply = body.reply === undefined || body.reply === null ? null : String(body.reply).trim();
            if (reply && reply.length > 2000) {
              return json({ error: "Keep the reply to 2000 characters." }, 400);
            }
            // "Email me a copy" — the whole record, no status change.
            const sendCopy = body.copy === true;
            if (!status && !resolution && !reply && !sendCopy) {
              return json({ error: "Nothing to change." }, 400);
            }
            const sql = neon(dbUrl);
            if (!(await ensureSupportTicketsSchema(sql))) {
              return json({ error: "Could not update your report" }, 500);
            }
            let row: any = null;
            if (status || resolution || reply) {
              // organization_id is in the WHERE clause: another org's ticket cannot be touched.
              row = await applySupportTicketUpdate(sql, {
                id,
                organizationId,
                status,
                resolution,
                reply: reply || null,
              });
            } else {
              const rows = await sql`
                SELECT * FROM support_tickets
                WHERE id = ${id} AND organization_id = ${organizationId}
                LIMIT 1
              `;
              row = (rows as any[])[0] || null;
            }
            if (!row) return json({ error: "Ticket not found" }, 404);
            const ticket = shapeSupportTicket(row);
            const ctx = parseTicketContext(row.context);
            const emailInput = {
              ...ticket,
              businessName: (ctx.organization && ctx.organization.name) || null,
              contextText: sendCopy ? renderSupportTicketContext(ctx) : null,
            };
            // The row is already written. A failed email is logged and reported back, never a
            // reason to lose the status change the customer can see in the dashboard.
            const send = async (
              mail: { to: string; subject: string; text: string; replyTo: string } | null,
              kind: string,
            ) => {
              if (!mail) return false;
              try {
                const ok = await deliverEmail(mail.to, mail.subject, mail.text, kind, organizationId, mail.replyTo);
                if (!ok) console.error(`[Support] ticket ${ticket.id} updated but "${mail.subject}" was NOT sent`);
                return ok;
              } catch (mailErr) {
                console.error(`[Support] ticket ${ticket.id} updated but the email threw:`, String(mailErr).slice(0, 160));
                return false;
              }
            };
            const resolutionEmailed =
              status === "resolved" ? await send(buildResolutionEmail(emailInput), "support_ticket_resolved") : false;
            const replyEmailed = reply ? await send(buildReplyEmail(emailInput), "support_ticket_reply") : false;
            const copyEmailed = sendCopy ? await send(buildTicketCopyEmail(emailInput), "support_ticket_copy") : false;
            return json({ ok: true, ticket, resolutionEmailed, replyEmailed, copyEmailed });
          } catch (err) {
            console.error("[Support API] PATCH", String(err).slice(0, 200));
            return json({ error: "Could not update your report" }, 500);
          }
        }
        if (pathname === "/api/settings" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const orgRows = await sql`SELECT * FROM organizations WHERE id = ${organizationId} LIMIT 1`;
            const org = orgRows[0] || null;
            const hours = await sql`SELECT * FROM business_hours WHERE organization_id = ${organizationId} ORDER BY day_of_week::int ASC`;
            const settingsRows = await sql`SELECT key, value FROM organization_settings WHERE organization_id = ${organizationId}`;
            const settings: Record<string, unknown> = {};
            for (const s of settingsRows as any[]) settings[s.key] = s.value;
            // The business's own line(s) — the number the dashboard shows and the owner hands
            // to customers. Org-scoped, never another org's number. An empty list is a real
            // answer: the number is still being provisioned, and the UI says so rather than
            // inventing one. (organizations.phone is the owner's personal mobile — never here.)
            const numberRows = await sql`
              SELECT phone_number, is_active FROM phone_numbers
              WHERE organization_id = ${organizationId}
              ORDER BY created_at ASC
            `;
            return json({
              organization: org ? {
                id: org.id, name: org.name, slug: org.slug, timezone: org.timezone,
                locale: org.locale, industry: org.industry, email: org.email, phone: org.phone,
                website: org.website, addressLine1: org.address_line1, city: org.city,
                state: org.state, postalCode: org.postal_code, transferNumber: org.transfer_number,
                // Texting is an explicit per-business opt-in (migration 0009, DEFAULT false).
                // Read-only here beyond the toggle in Settings: the honest state, not a promise.
                smsEnabled: org.sms_enabled === true || org.sms_enabled === "1" || org.sms_enabled === 1,
              } : null,
              phoneNumbers: (numberRows as any[]).map((p: any) => ({
                phoneNumber: p.phone_number,
                isActive: p.is_active === true || p.is_active === "1",
              })),
              businessHours: (hours as any[]).map((h: any) => ({
                dayOfWeek: h.day_of_week, openTime: h.open_time, closeTime: h.close_time, isClosed: h.is_closed,
              })),
              settings,
            });
          } catch (err) {
            console.error("[Settings API]", String(err).slice(0, 200));
            return json({ error: "Failed to fetch settings" }, 500);
          }
        }
        if (pathname === "/api/settings" && req.method === "PUT") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const body = (await req.json().catch(() => ({}))) as Record<string, any>;
            // Org fields
            if (typeof body.name === "string") await sql`UPDATE organizations SET name = ${body.name}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.industry === "string") await sql`UPDATE organizations SET industry = ${body.industry}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.timezone === "string") await sql`UPDATE organizations SET timezone = ${body.timezone}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.locale === "string") await sql`UPDATE organizations SET locale = ${body.locale}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.phone === "string") await sql`UPDATE organizations SET phone = ${body.phone}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.email === "string") await sql`UPDATE organizations SET email = ${body.email}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.website === "string") await sql`UPDATE organizations SET website = ${body.website}, updated_at = NOW() WHERE id = ${organizationId}`;
            // A blank string is "the field was left empty", not "turn press-3 transfer off":
            // only an explicit null clears the target.
            const tn = typeof body.transferNumber === "string" ? body.transferNumber.trim() : body.transferNumber;
            if ((typeof tn === "string" && tn.length > 0) || tn === null) await sql`UPDATE organizations SET transfer_number = ${tn}, updated_at = NOW() WHERE id = ${organizationId}`;
            if (typeof body.smsEnabled === "boolean") await sql`UPDATE organizations SET sms_enabled = ${body.smsEnabled}, updated_at = NOW() WHERE id = ${organizationId}`;
            // Business hours upsert
            if (Array.isArray(body.businessHours)) {
              for (const bh of body.businessHours) {
                const dow = String(bh?.dayOfWeek ?? "");
                if (!/^[0-6]$/.test(dow)) continue;
                // business_hours.open_time / close_time are NOT NULL, and the settings page sends
                // null for every day toggled off (Saturday and Sunday by default) — which made
                // EVERY save from that page fail with a 500. is_closed is the real signal, so a
                // closed day stores the default times rather than null.
                const openTime = bh?.openTime || "09:00";
                const closeTime = bh?.closeTime || "17:00";
                const isClosed = !!bh?.isClosed;
                await sql`
                  INSERT INTO business_hours (id, organization_id, day_of_week, open_time, close_time, is_closed, created_at, updated_at)
                  VALUES (gen_random_uuid(), ${organizationId}, ${dow}, ${openTime}, ${closeTime}, ${isClosed}, NOW(), NOW())
                  ON CONFLICT (organization_id, day_of_week)
                  DO UPDATE SET open_time = EXCLUDED.open_time, close_time = EXCLUDED.close_time, is_closed = EXCLUDED.is_closed, updated_at = NOW()
                `;
              }
            }
            // Free-form settings keys (smsSummaries, services, etc.)
            const reserved = ["name", "timezone", "locale", "email", "phone", "website", "industry", "addressLine1", "addressLine2", "city", "state", "postalCode", "businessHours", "transferNumber", "smsEnabled"];
            for (const [key, value] of Object.entries(body)) {
              if (reserved.includes(key) || value === undefined) continue;
              await sql`
                INSERT INTO organization_settings (id, organization_id, key, value, created_at, updated_at)
                VALUES (gen_random_uuid(), ${organizationId}, ${key}, ${JSON.stringify(value)}::jsonb, NOW(), NOW())
                ON CONFLICT (organization_id, key)
                DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
              `;
            }
            return json({ success: true });
          } catch (err) {
            console.error("[Settings PUT]", String(err).slice(0, 200));
            return json({ error: "Failed to update settings" }, 500);
          }
        }
        // ── Billing controls (owner 2026-11-19) ──────────────────────
        // GET  /api/billing/manage — what the Billing page shows: plan, price, member since,
        //      whether the 30-day gate is open, whether a cancellation is pending and whether the
        //      three-month credit has already been applied. Real rows and real Stripe only.
        // POST /api/billing/cancel — cancel at the END of the paid period, require one of the six
        //      reasons, store it, email the team. Never cancels without STRIPE_SECRET_KEY.
        // POST /api/billing/resume — undo a pending cancellation.
        // The logic lives in src/lib/billing-controls.ts so both serve.ts trees and the vite-dev
        // route files cannot drift. FOUNDER50 is not read, changed or capped anywhere here.
        if (pathname === "/api/billing/manage" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const manage = await getBillingManage({
              sql: sql as any,
              stripeKey: process.env.STRIPE_SECRET_KEY || "",
              organizationId: auth.organizationId,
            });
            return json(manage);
          } catch (err) {
            console.error("[Billing manage]", String(err).slice(0, 200));
            return json({ error: "Could not read billing settings" }, 500);
          }
        }
        if (pathname === "/api/billing/cancel" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const body = (await req.json().catch(() => ({}))) as {
              reason?: string;
              comment?: string;
              disposition?: string;
              forward_to?: string;
            };
            let requestedByEmail: string | null = null;
            let businessName = "your business";
            try {
              const userRows = await sql`SELECT email FROM users WHERE id = ${auth.userId} LIMIT 1`;
              requestedByEmail = userRows[0]?.email || null;
              const orgRows = await sql`SELECT name FROM organizations WHERE id = ${auth.organizationId} LIMIT 1`;
              if (orgRows[0]?.name) businessName = orgRows[0].name;
            } catch { /* the reason is still stored without an email */ }
            const result = await cancelSubscription({
              sql: sql as any,
              stripeKey: process.env.STRIPE_SECRET_KEY || "",
              organizationId: auth.organizationId,
              reason: String(body.reason || ""),
              comment: body.comment ? String(body.comment) : null,
              requestedByEmail,
              disposition: body.disposition ? String(body.disposition) : "nowhere",
              forwardTo: body.forward_to ? String(body.forward_to) : null,
            });
            if (!result.ok) return json({ error: result.error }, result.status);
            // The customer's copy: what the dialog promised, plus the one line that offers to keep
            // the number somewhere else (porting is handled by hand — it is not built).
            if (requestedByEmail) {
              const mail = cancellationEmail({
                businessName,
                numbers: result.numbers || [],
                paidUntil: result.cancelsAt || null,
                disposition: result.disposition || "nowhere",
                forwardTo: result.forwardTo || null,
                forwardUntil: result.forwardUntil || null,
                releaseOn: result.releaseOn || null,
              });
              const customerOk = await deliverEmail(requestedByEmail, mail.subject, mail.body, "billing", auth.organizationId);
              if (!customerOk) console.error(`[Billing cancel] org ${auth.organizationId}: customer email did NOT send`);
            }
            // The team hears about every cancellation with the plan, the tenure, the reason and
            // this org's last 30 days, so the reason can be acted on instead of just recorded.
            const lines = [
              `Plan: ${result.plan || "unknown"}${result.amount ? ` ($${(result.amount / 100).toFixed(2)}/mo)` : ""}`,
              `Member since: ${result.memberSince ? new Date(result.memberSince).toISOString().slice(0, 10) : "unknown"} (${result.tenureDays ?? "?"} days)`,
              `Reason: ${String(body.reason || "")}`,
              `Comment: ${body.comment ? String(body.comment) : "(none)"}`,
              `Plan stays active until: ${result.cancelsAt ? new Date(result.cancelsAt).toISOString().slice(0, 10) : "unknown"}`,
              `Numbers: ${(result.numbers || []).join(", ") || "none on file"}`,
              result.disposition === "forward" && result.forwardTo
                ? `Calls after that: forward to ${result.forwardTo} until ${String(result.forwardUntil || "").slice(0, 10)}, then out-of-service for two weeks`
                : `Calls after that: out-of-service message for two weeks`,
              `Release on: ${String(result.releaseOn || "").slice(0, 10) || "unknown"}`,
              `Last 30 days: ${result.usage?.calls ?? 0} calls answered, ${result.usage?.bookings ?? 0} appointments booked`,
              `Requested by: ${requestedByEmail || "unknown"}`,
              `Organization: ${auth.organizationId}`,
            ];
            const subject = `Cancellation: ${result.plan || "plan"} — ${String(body.reason || "")}`;
            const sent = await deliverEmail(SUPPORT_INBOX, subject, lines.join("\n"), "billing", auth.organizationId);
            if (!sent) console.error(`[Billing cancel] org ${auth.organizationId} cancelled but the team email did NOT send`);
            return json({
              cancelled: true,
              cancelsAt: result.cancelsAt,
              plan: result.plan,
              amount: result.amount,
              disposition: result.disposition,
              forwardTo: result.forwardTo,
              forwardUntil: result.forwardUntil,
              releaseOn: result.releaseOn,
              numbers: result.numbers || [],
            });
          } catch (err) {
            console.error("[Billing cancel]", String(err).slice(0, 200));
            return json({ error: "Could not cancel the subscription" }, 500);
          }
        }
        if (pathname === "/api/billing/resume" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            const result = await resumeSubscription({
              sql: sql as any,
              stripeKey: process.env.STRIPE_SECRET_KEY || "",
              organizationId: auth.organizationId,
            });
            if (!result.ok) return json({ error: result.error }, result.status);
            return json({ resumed: true, cancelsAt: null });
          } catch (err) {
            console.error("[Billing resume]", String(err).slice(0, 200));
            return json({ error: "Could not resume the subscription" }, 500);
          }
        }
        // ── Billing API ──────────────────────────────────────────────
        if (pathname === "/api/billing" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const PLANS = [
              { id: "starter", name: "Starter", priceMonthly: 99, priceAnnual: 79, includedPhoneLines: 1, includedAiMinutes: 500, includedSmsMessages: 200, stripePriceId: "price_1TxrHbP7NtNpgQde64Zp1tgM", stripePaymentLink: "https://buy.stripe.com/6oU5kD6rW2C52Fd1D3aVa02" },
              { id: "growth", name: "Growth", priceMonthly: 199, priceAnnual: 159, includedPhoneLines: 2, includedAiMinutes: 2000, includedSmsMessages: 1000, stripePriceId: "price_1TxrJCP7NtNpgQdeNBA9dxqn", stripePaymentLink: "https://buy.stripe.com/eVq14ng2w90tfrZ4PfaVa03", popular: true },
              { id: "scale", name: "Scale", priceMonthly: 399, priceAnnual: 319, includedPhoneLines: 5, includedAiMinutes: 10000, includedSmsMessages: 5000, stripePriceId: "price_1TxrKSP7NtNpgQdeh8Jh1P2Z", stripePaymentLink: "https://buy.stripe.com/14AaEX03ygsVbbJchHaVa04" },
            ];
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return json({ subscription: null, usage: { aiMinutesUsed: 0, aiMinutesLimit: 500, aiMinutesPercent: 0, smsUsed: 0, smsLimit: 200, smsPercent: 0, phoneLinesUsed: 1, phoneLinesLimit: 1, phoneLinesPercent: 100 }, plans: PLANS, invoices: [], stripeCustomerPortalUrl: null });
            }
            const sql = neon(dbUrl);
            const subRows = await sql`
              SELECT s.id, s.status, s.billing_cycle, s.stripe_customer_id,
                     s.current_period_start, s.current_period_end, s.trial_ends_at, s.cancel_at_period_end,
                     p.name as plan_id, p.display_name as plan_name, p.price_monthly_cents,
                     p.included_ai_minutes, p.included_phone_lines, p.included_sms_messages
              FROM subscriptions s
              LEFT JOIN subscription_plans p ON s.plan_id = p.id
              WHERE s.organization_id = ${organizationId}
              ORDER BY s.created_at DESC
              LIMIT 1
            `;
            const sub = subRows[0] || null;
            const now = new Date();
            const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
            const usageRows = await sql`SELECT record_type, SUM(quantity) as qty FROM usage_records WHERE organization_id = ${organizationId} AND recorded_at >= ${monthStart}::timestamptz GROUP BY record_type`;
            const usageMap: Record<string, number> = {};
            for (const u of usageRows as any[]) usageMap[u.record_type] = Number(u.qty || 0);
            // AI-minutes for the calendar month, counted from real voice conversations:
            // ended_at - started_at per call, rounded up to whole minutes. Nothing ever wrote
            // usage_records.ai_minutes, so this is what makes the bar show real usage. Falls
            // back to the usage_records sum when the org has no ended calls this month.
            // Counting only — never blocks, caps or bills a call.
            let aiMinutesUsed = usageMap["ai_minutes"] || 0;
            try {
              const callRows = await sql`
                SELECT started_at, ended_at FROM conversations
                WHERE organization_id = ${organizationId}
                  AND type = 'call'
                  AND status <> 'missed'::conversation_status
                  AND COALESCE(ai_handled, true)
                  AND ended_at IS NOT NULL
                  AND started_at >= ${monthStart}::timestamptz
              `;
              if (callRows.length > 0) {
                aiMinutesUsed = sumAiMinutes(callRows.map((r: any) => ({ startedAt: r.started_at, endedAt: r.ended_at })));
              }
            } catch (err) {
              // Never break the billing page over usage counting.
              console.warn("[Billing API] ai-minute count failed:", String(err).slice(0, 140));
            }
            const smsUsed = (usageMap["sms_outbound"] || 0) + (usageMap["sms_inbound"] || 0);
            const aiLimit = sub?.included_ai_minutes || 500;
            const smsLimit = sub?.included_sms_messages || 200;
            const phoneLimit = sub?.included_phone_lines || 1;
            return json({
              subscription: sub ? {
                id: sub.id, planId: sub.plan_id, planName: sub.plan_name, status: sub.status,
                billingCycle: sub.billing_cycle,
                priceMonthly: sub.price_monthly_cents ? Number(sub.price_monthly_cents) / 100 : null,
                currentPeriodStart: sub.current_period_start ? new Date(sub.current_period_start).toISOString() : null,
                currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end).toISOString() : null,
                trialEndsAt: sub.trial_ends_at ? new Date(sub.trial_ends_at).toISOString() : null,
                cancelAtPeriodEnd: sub.cancel_at_period_end,
              } : null,
              usage: {
                aiMinutesUsed, aiMinutesLimit: aiLimit, aiMinutesPercent: aiLimit ? Math.round((aiMinutesUsed / aiLimit) * 100) : 0,
                smsUsed, smsLimit, smsPercent: smsLimit ? Math.round((smsUsed / smsLimit) * 100) : 0,
                phoneLinesUsed: 1, phoneLinesLimit: phoneLimit, phoneLinesPercent: phoneLimit ? Math.round((1 / phoneLimit) * 100) : 100,
              },
              plans: PLANS,
              invoices: [],
              stripeCustomerPortalUrl: sub?.stripe_customer_id ? `https://billing.stripe.com/p/login/${sub.stripe_customer_id}` : null,
            });
          } catch (err) {
            console.error("[Billing API]", String(err).slice(0, 200));
            return json({ error: "Billing request failed" }, 500);
          }
        }
        if (pathname === "/api/billing/change-plan" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const organizationId = auth.organizationId;
            const body = (await req.json().catch(() => ({}))) as { plan?: string };
            const plan = body.plan;
            const validPlans = ["basic", "starter", "growth", "scale"];
            if (!plan || !validPlans.includes(plan)) return json({ error: "Invalid plan" }, 400);
            const dbUrl = process.env.DATABASE_URL;
            if (dbUrl) {
              const sql = neon(dbUrl);
              await sql`
                INSERT INTO organization_settings (id, organization_id, key, value, created_at, updated_at)
                VALUES (gen_random_uuid(), ${organizationId}, 'requested_plan', ${JSON.stringify(plan)}::jsonb, NOW(), NOW())
                ON CONFLICT (organization_id, key)
                DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
              `;
            }
            return json({ success: true, message: `Plan change to ${plan} requested`, plan });
          } catch (err) {
            console.error("[Billing change-plan]", String(err).slice(0, 200));
            return json({ error: "Failed to change plan" }, 500);
          }
        }
        // ── Calendar Connect (Google OAuth) ─────────────────────────
        if (pathname === "/api/calendar/connect/google" && req.method === "GET") {
          try {
            if (!googleConfigured()) {
              return json({ error: "Google Calendar is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI." }, 503);
            }
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const e = googleEnv();
            const { SignJWT } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            const state = await new SignJWT({
              organizationId: auth.organizationId, userId: auth.userId, role: auth.role,
              purpose: "google_calendar_connect", nonce: crypto.randomUUID(),
            }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("15m")
              .sign(new TextEncoder().encode(secKey));
            const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(e.clientId)}&redirect_uri=${encodeURIComponent(e.redirectUri)}&response_type=code&scope=${encodeURIComponent("https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email")}&access_type=offline&prompt=consent&include_granted_scopes=true&state=${encodeURIComponent(state)}`;
            return json({ url: authUrl });
          } catch (err) {
            console.error("[Calendar connect]", String(err).slice(0, 200));
            return json({ error: "Failed to start Google Calendar connection" }, 500);
          }
        }
        if (pathname === "/api/calendar/oauth/google/callback" && req.method === "GET") {
          const redirectTo = (qs: string) => new Response(null, { status: 302, headers: { Location: "/dashboard/settings" + qs } });
          try {
            const url = new URL(req.url);
            const code = url.searchParams.get("code") || "";
            const state = url.searchParams.get("state") || "";
            const gerr = url.searchParams.get("error") || "";
            if (gerr) return redirectTo("?calendar=error&reason=" + encodeURIComponent(gerr));
            if (!code || !state) return redirectTo("?calendar=error&reason=missing_params");
            const { jwtVerify } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            let payload: any;
            try {
              const r = await jwtVerify(state, new TextEncoder().encode(secKey));
              payload = r.payload;
            } catch {
              return redirectTo("?calendar=error&reason=invalid_state");
            }
            if (payload.purpose !== "google_calendar_connect") return redirectTo("?calendar=error&reason=invalid_state");
            const organizationId = payload.organizationId as string;
            const userId = (payload.userId as string) || "";
            if (!organizationId) return redirectTo("?calendar=error&reason=no_org");
            const tokens = await exchangeGoogleCode(code);
            if (!tokens?.access_token) return redirectTo("?calendar=error&reason=token_exchange_failed");
            const email = (await getGoogleUserEmail(tokens.access_token)) || "";
            const accessEnc = await encryptToken(tokens.access_token);
            const refreshEnc = tokens.refresh_token ? await encryptToken(tokens.refresh_token) : null;
            const expiresAt = tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return redirectTo("?calendar=error&reason=db_not_configured");
            const sql = neon(dbUrl);
            await sql`
              INSERT INTO calendar_integrations (id, organization_id, user_id, provider, provider_email, access_token_encrypted, refresh_token_encrypted, token_expires_at, sync_enabled, calendar_id, calendar_name, created_at, updated_at)
              VALUES (gen_random_uuid(), ${organizationId}, ${userId}, 'google', ${email || "unknown@google.com"}, ${accessEnc}, ${refreshEnc}, ${expiresAt}, true, 'primary', 'Google Calendar', NOW(), NOW())
              ON CONFLICT (organization_id, provider, provider_email)
              DO UPDATE SET access_token_encrypted = EXCLUDED.access_token_encrypted, refresh_token_encrypted = EXCLUDED.refresh_token_encrypted, token_expires_at = EXCLUDED.token_expires_at, sync_enabled = true, user_id = EXCLUDED.user_id, updated_at = NOW()
            `;
            return redirectTo("?calendar=connected&email=" + encodeURIComponent(email || ""));
          } catch (err) {
            console.error("[Calendar callback]", String(err).slice(0, 300));
            return redirectTo("?calendar=error&reason=exception");
          }
        }
        if (pathname === "/api/calendar/disconnect" && req.method === "POST") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return json({ error: "DB not configured" }, 500);
            const sql = neon(dbUrl);
            await sql`DELETE FROM calendar_integrations WHERE organization_id = ${auth.organizationId} AND provider = 'google'`;
            return json({ success: true });
          } catch (err) {
            console.error("[Calendar disconnect]", String(err).slice(0, 200));
            return json({ error: "Failed to disconnect" }, 500);
          }
        }
        if (pathname === "/api/calendar/status" && req.method === "GET") {
          try {
            const auth = await requireOrgAuth(req);
            if (auth instanceof Response) return auth;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return json({ configured: googleConfigured(), connected: false, provider: null, email: null, syncEnabled: false });
            }
            const sql = neon(dbUrl);
            const rows = await sql`
              SELECT provider, provider_email, sync_enabled, calendar_id, calendar_name, last_synced_at, token_expires_at
              FROM calendar_integrations
              WHERE organization_id = ${auth.organizationId} AND provider = 'google'
              ORDER BY created_at DESC LIMIT 1
            `;
            const conn = rows[0] || null;
            return json({
              configured: googleConfigured(),
              connected: !!conn,
              provider: conn?.provider || null,
              email: conn?.provider_email || null,
              syncEnabled: !!conn?.sync_enabled,
              calendarId: conn?.calendar_id || null,
              calendarName: conn?.calendar_name || null,
              lastSyncedAt: conn?.last_synced_at ? new Date(conn.last_synced_at).toISOString() : null,
            });
          } catch (err) {
            console.error("[Calendar status]", String(err).slice(0, 200));
            return json({ error: "Failed to load calendar status" }, 500);
          }
        }
        // ── Contacts API ─────────────────────────────────────────────
        if (pathname === "/api/contacts" && req.method === "GET") {
          try {
            const authHeader = req.headers.get("Authorization") || "";
            const t = authHeader.replace("Bearer ", "");
            if (!t) {
              return new Response(JSON.stringify({ error: "Authentication required" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const { jwtVerify } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            let payload: any;
            try { const r = await jwtVerify(t, new TextEncoder().encode(secKey)); payload = r.payload; }
            catch { return new Response(JSON.stringify({ error: "Invalid token" }), { status: 401, headers: { "Content-Type": "application/json" } }); }
            const organizationId = payload.organizationId as string;

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) return new Response(JSON.stringify({ error: "DB not configured" }), { status: 500, headers: { "Content-Type": "application/json" } });
            const sql = neon(dbUrl);
            const url = new URL(req.url);
            const q = url.searchParams.get("q") || "";
            const limit = parseInt(url.searchParams.get("limit") || "20", 10);
            const offset = parseInt(url.searchParams.get("offset") || "0", 10);

            let rows: any[];
            let total: number;

            if (q) {
              const pattern = `%${q}%`;
              rows = await sql`
                SELECT * FROM contacts
                WHERE organization_id = ${organizationId}
                  AND (first_name ILIKE ${pattern} OR last_name ILIKE ${pattern}
                       OR email ILIKE ${pattern} OR phone ILIKE ${pattern})
                ORDER BY updated_at DESC
                LIMIT ${limit} OFFSET ${offset}
              `;
              const countRow = await sql`
                SELECT COUNT(*) as count FROM contacts
                WHERE organization_id = ${organizationId}
                  AND (first_name ILIKE ${pattern} OR last_name ILIKE ${pattern}
                       OR email ILIKE ${pattern} OR phone ILIKE ${pattern})
              `;
              total = Number(countRow[0]?.count || 0);
            } else {
              rows = await sql`
                SELECT * FROM contacts
                WHERE organization_id = ${organizationId}
                ORDER BY updated_at DESC
                LIMIT ${limit} OFFSET ${offset}
              `;
              const countRow = await sql`SELECT COUNT(*) as count FROM contacts WHERE organization_id = ${organizationId}`;
              total = Number(countRow[0]?.count || 0);
            }

            return new Response(JSON.stringify({ contacts: rows, total, limit, offset }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Contacts API]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Failed to fetch contacts" }), { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Chat API (keyword fallback + optional Gemini) ──────────
        if (pathname === "/api/chat" && req.method === "POST") {
          try {
            const body = await req.json() as { message?: string; lang?: string };
            const { message = "", lang = "en" } = body;
            if (!message.trim()) {
              return new Response(JSON.stringify({ reply: "" }),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }
            const apiKey = process.env.GEMINI_API_KEY || "";
            const msg = message.toLowerCase();
            const isEs = lang === "es";
            // Explicit callback request with a phone/email → alert the owner for real.
            // No contact address → nothing is sent and the guardrails keep the reply honest.
            const callbackContact = detectCallbackContact(message);
            if (callbackContact) void alertOwnerOfCallbackRequest(callbackContact, message);
            // Same-day priority support: text the owner when a visitor asks for a human.
            if (isSupportEscalation(message)) {
              void notifyOwnerOfSupportRequest("web chat", `Message: "${message.slice(0, 300)}\nLanguage: ${lang}`);
              return new Response(JSON.stringify({
                reply: isEs
                  ? "Gracias — he avisado a nuestro equipo. Para ayuda más rápida, llama al (727) 966-7556 o escribe a hello@receptionai.store."
                  : "Thanks — I've flagged this to our team. For the fastest help, call (727) 966-7556 or email hello@receptionai.store.",
              }), { status: 200, headers: { "Content-Type": "application/json" } });
            }

            // Keyword fallback, used only when the model is unavailable.
            // Whole-word matching only: substring matching answered the wrong question
            // (e.g. "do" inside "window", "plan" inside "planning").
            const fallback = (reason: string) => {
              // Accent-insensitive whole-word matching: "qué hacen" must match "que hacen" and
              // "facturación" must match "facturacion". Substring matching answered the wrong
              // question (e.g. "do" inside "window", "plan" inside "planning").
              const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
              const nmsg = norm(msg);
              const has = (...words: string[]) => words.some((w) => new RegExp(`\\b${norm(w)}\\b`, "i").test(nmsg));
              // Branch ORDER matters: contract/cancellation sit above pricing ("plan"/"planes" is a
              // pricing keyword), trial sits above demo ("prueba" is a demo keyword), and coming-soon
              // sits above services ("funciones"/"features" is a services keyword). Every answer below
              // uses ONLY facts the model path is given, and fits the 300-char reply cap.
              if (has("contract", "contracts", "commitment", "binding", "long-term", "contrato", "contratos", "compromiso", "obligacion", "a plazo")) {
                return isEs
                  ? "Sin contratos — todos los planes son mensuales y puedes cancelar cuando quieras."
                  : "No contracts — every plan is month-to-month and you can cancel anytime.";
              }
              if (has("cancel", "cancellation", "cancelar", "cancela", "cancelo", "cancelas", "cancelan", "cancelacion", "darse de baja", "darme de baja", "dar de baja")) {
                return isEs
                  ? "Puedes cancelar cuando quieras desde tu panel (Facturación → cancelar) o escribiendo a hello@receptionai.store — sin cargos."
                  : "Cancel anytime from your dashboard (Billing → cancel) or email hello@receptionai.store — no cancellation fees.";
              }
              if (has("price", "prices", "pricing", "cost", "costs", "precio", "precios", "costo", "costos", "tarifa", "tarifas", "plan", "plans", "planes", "how much", "cuanto")) {
                return isEs
                  ? "Planes: Starter $99/mes (1 linea, 500 min IA), Growth $199/mes (2 lineas, 2000 min IA), Scale $399/mes (ilimitado)."
                  : "Plans: Starter $99/mo (1 line, 500 AI-min), Growth $199/mo (2 lines, 2,000 AI-min), Scale $399/mo (unlimited).";
              }
              // Trial sits ABOVE demo: "prueba" is also a demo keyword, and there is no free trial.
              if (has("trial", "free trial", "free version", "free month", "prueba gratis", "prueba gratuita", "mes gratis", "version gratuita")) {
                return isEs
                  ? "No hay prueba gratis — los planes son suscripciones mensuales y el primer mes se cobra al momento de la compra. Puedes probar la demo en vivo llamando al (727) 966-7556."
                  : "There's no free trial — plans are monthly subscriptions and the first month is charged at checkout. You can try the live demo first: call (727) 966-7556.";
              }
              if (has("billing", "billed", "bill", "invoice", "invoices", "charged", "charge", "charges", "facturacion", "factura", "facturas", "cobran", "cobro", "cobrar", "pago", "pagos")) {
                return isEs
                  ? "El primer mes se cobra al momento de la compra y después se renueva automáticamente cada mes hasta que canceles. Precio de fundador: 50% de descuento los primeros 3 meses para los primeros 100 clientes."
                  : "The first month is charged at checkout, then it renews automatically each month until you cancel. Founder pricing: 50% off the first 3 months for the first 100 customers.";
              }
              if (has("hours", "hour", "business hours", "open", "abierto", "abren", "horario", "horarios", "24/7", "24-7", "what time", "a que hora")) {
                return isEs
                  ? "La recepcionista IA contesta 24/7, sin horario de oficina: llamadas y chat web de día y de noche en inglés y español. Las citas siguen el horario que configures en el calendario."
                  : "The AI receptionist answers 24/7 — there are no business hours. Calls and web chat are handled day and night in English and Spanish, and bookings follow the hours you set.";
              }
              // Coming-soon sits ABOVE services: "funciones"/"features" is a services keyword.
              if (has("coming soon", "roadmap", "upcoming", "future", "not yet available", "proximamente", "por venir", "futuro", "planean", "van a agregar", "todavia no", "que sigue")) {
                return isEs
                  ? "Disponible hoy: llamadas 24/7 en inglés y español, citas por teléfono y web, confirmaciones y recordatorios por correo para las reservas hechas en la web, buzón de voz, avisos de llamadas perdidas, chat web, transferencia al dueño y calendario. Próximamente: WhatsApp, Facebook, bandeja unificada, horarios por miembro."
                  : "Live today: 24/7 calls in English and Spanish, booking by phone and web, email confirmations and reminders for bookings made on the web, voicemail with playable recordings, missed-call alerts, web chat, owner transfer, built-in calendar, call analytics. Coming soon: WhatsApp, Facebook, unified inbox, team schedules.";
              }
              // Services: the same capabilities the model path is given as facts.
              if (has("services", "service", "servicios", "servicio", "features", "feature", "funciones", "funcion", "what do you do", "what do you offer", "que hace", "que hacen", "que ofrece", "que ofrecen", "ofrece", "ofrecen")) {
                return isEs
                  ? "ReceptionAI contesta llamadas 24/7 en inglés y español, agenda citas por teléfono y en la web, envía confirmación y recordatorios por correo a quien reserva en la web y te manda un resumen después de cada llamada. También recibe mensajes de voz, avisa de llamadas perdidas, tiene chat web y transfiere llamadas al dueño."
                  : "ReceptionAI answers calls 24/7 in English and Spanish, books appointments by phone and web, emails a booking made on the web a confirmation and reminders, and emails you a summary after every call. It also catches voicemail, alerts you to missed calls, runs web chat, and can transfer callers to you.";
              }
              if (has("book", "booking", "appointment", "appointments", "reserva", "reservas", "reservar", "cita", "citas")) {
                return isEs
                  ? "Reserva una demo llamando al (727) 966-7556, o registrate en receptionai.store/signup. Los planes empiezan en $99 al mes."
                  : "Book a demo by calling (727) 966-7556, or sign up at receptionai.store/signup. Plans start at $99/month.";
              }
              if (has("demo", "try", "probar", "prueba", "test")) {
                return isEs
                  ? "Prueba la demo llamando al (727) 966-7556, o registrate en receptionai.store/signup. Los planes empiezan en $99 al mes."
                  : "Try the live demo by calling (727) 966-7556, or sign up at receptionai.store/signup. Plans start at $99/month.";
              }
              if (has("signup", "sign up", "register", "start", "registrate", "registrarme", "registro", "empezar")) {
                return isEs
                  ? "Registrate en receptionai.store/signup. Los planes empiezan en $99 al mes."
                  : "Sign up at receptionai.store/signup. Plans start at $99/month.";
              }
              if (has("calendar", "schedule", "calendario", "agenda", "agendar")) {
                return isEs
                  ? "Calendario incorporado con horario de atencion preconfigurado, sin Google. Tus clientes reservan por telefono, chat o web; las reservas hechas en la web reciben confirmacion por correo."
                  : "Built-in calendar with business hours preset - no Google setup. Clients book by phone, chat, or web; a booking made on the web gets an email confirmation.";
              }
              if (has("support", "soporte", "talk to a person", "hablar con una persona", "hablar con alguien", "atencion al cliente", "customer service", "servicio al cliente", "help desk")) {
                return isEs
                  ? "Para hablar con una persona, escribe a hello@receptionai.store o llama a nuestra demo en vivo al (727) 966-7556. El plan Scale incluye soporte prioritario 24/7 con respuesta humana el mismo día."
                  : "For a person, email hello@receptionai.store or call our live demo line at (727) 966-7556. The Scale plan includes 24/7 priority support with a same-day human response.";
              }
              if (has("callback", "call back", "call me", "contact me", "reach me", "llamame", "llamarme", "que me llamen", "contactenme", "que me contacten", "escribeme", "escribirme")) {
                return isEs
                  ? "Deja tu teléfono o correo en este chat y lo anoto para nuestro equipo. Para hablar con una persona ahora, llama a nuestra demo en vivo al (727) 966-7556."
                  : "Leave your phone or email in this chat and I'll note it for our team. For a human right now, call our live demo line at (727) 966-7556.";
              }
              if (/\b(hi|hello|hey|hola|buenas|saludos)\b/.test(nmsg)) {
                return isEs
                  ? "Hola! Como puedo ayudarte? Puedo contarte sobre planes, funciones o como reservar una demo."
                  : "Hi! How can I help? I can tell you about plans, features, or how to book a demo.";
              }
              // No keyword matched: say so honestly instead of guessing.
              return isEs
                ? "No estoy segura de eso — lo dejaré anotado para nuestro equipo. También puedes escribir a hello@receptionai.store o llamar a nuestra demo en vivo al (727) 966-7556."
                : "I'm not sure about that — I'll flag it for our team. You can also email hello@receptionai.store or call our live demo at (727) 966-7556.";
            };
            // Reply-length cap: cut at a real sentence end, never mid-sentence or mid-word.
            const REPLY_MAX_CHARS = 300;
            const REPLY_MIN_SENTENCE = 150;
            const capReply = (raw: string): string => {
              const text = raw.trim();
              if (text.length <= REPLY_MAX_CHARS) return text;
              const head = text.slice(0, REPLY_MAX_CHARS);
              let sentenceEnd = -1;
              for (let i = head.length - 1; i >= 0; i--) {
                const ch = text[i];
                if (ch === "." || ch === "!" || ch === "?" || ch === "…") {
                  const next = text[i + 1];
                  if (next === undefined || /\s/.test(next)) { sentenceEnd = i; break; }
                }
              }
              if (sentenceEnd >= REPLY_MIN_SENTENCE - 1) return text.slice(0, sentenceEnd + 1).trim();
              const space = text.lastIndexOf(" ", REPLY_MAX_CHARS - 1);
              const cutAt = space > 0 ? space : REPLY_MAX_CHARS - 1;
              return text.slice(0, cutAt).trim().replace(/[.,;:!?]+$/, "") + "…";
            };
            let failReason = apiKey ? "" : "no gemini api key";
            if (apiKey) {
              const startedAt = Date.now();
              try {
                // Product facts — EN and ES must carry THE SAME facts (full parity): every
                // English fact has a fluent Spanish equivalent below. Never add a fact to one
                // language only, and keep every line true today (future features are marked
                // "coming soon").
                const FACT_LINES_EN = [
                  "- Plans: Starter $99/mo (1 line, 500 AI-min), Growth $199/mo (2 lines, 2,000 AI-min), Scale $399/mo (unlimited lines, 10,000+ AI-min).",
                  "- No long-term contracts: every plan is month-to-month. Cancel anytime before the next renewal — it takes effect at the end of the current paid month, with no cancellation fee.",
                  "- How to cancel: from your account dashboard (Settings → Billing → cancel) or email hello@receptionai.store.",
                  "- Billing: the first month is charged at checkout, then it renews monthly automatically. Founder pricing: 50% off the first 3 months for the first 100 customers.",
                  "- Live today: answers calls 24/7 in English and Spanish; books appointments by phone and on the web; emails a booking made on the web a confirmation and reminders (a phone booking leaves no email, so nothing is emailed); sends a post-call email summary to the owner after every call; recognizes returning callers.",
                  "- Live today: catches voicemail and sends missed-call alerts; web chat; email notifications; “talk to the owner” call transfer (press 3); built-in calendar with preset business hours (no Google account needed).",
                  "- Free live demo line: call (727) 966-7556.",
                  "- Support: email hello@receptionai.store.",
                  "- Coming soon (NOT live yet — say so honestly if asked): WhatsApp and Facebook messaging, a unified multi-channel inbox, per-member team schedules and routing, custom call scripts, and sentiment-based smart handoff.",
                  "- Scale plan: 24/7 priority support with same-day human response; web-chat requests for a human or support are passed to the team.",
                ];
                const FACT_LINES_ES = [
                  "- Planes: Starter $99/mes (1 línea, 500 min IA), Growth $199/mes (2 líneas, 2000 min IA), Scale $399/mes (líneas ilimitadas, más de 10,000 min IA).",
                  "- Sin contratos a largo plazo: todos los planes son mes a mes. Puedes cancelar cuando quieras antes de la próxima renovación — se hace efectivo al final del mes que ya pagaste, sin cargo por cancelación.",
                  "- Cómo cancelar: desde el panel de tu cuenta (Configuración → Facturación → cancelar) o escribiendo a hello@receptionai.store.",
                  "- Facturación: el primer mes se cobra al momento de la compra y después se renueva automáticamente cada mes. Precio de fundador: 50% de descuento los primeros 3 meses para los primeros 100 clientes.",
                  "- Disponible hoy: contesta llamadas 24/7 en inglés y español; agenda citas por teléfono y en la web; envía confirmación y recordatorios por correo a quien reserva en la web (una reserva por teléfono no deja correo, así que no se envía nada); manda al dueño un resumen por correo después de cada llamada; reconoce a los clientes que vuelven a llamar.",
                  "- Disponible hoy: recibe mensajes de voz y avisa de llamadas perdidas; chat en la web; notificaciones por correo; transferencia “hablar con el dueño” (presione 3); calendario incorporado con el horario de atención ya configurado (sin cuenta de Google).",
                  "- Línea de demostración gratuita: llama al (727) 966-7556.",
                  "- Soporte: escribe a hello@receptionai.store.",
                  "- Próximamente (TODAVÍA no disponible — dilo con honestidad si te preguntan): mensajería por WhatsApp y Facebook, bandeja de entrada unificada multicanal, panel de analíticas avanzadas, horarios y enrutamiento por miembro del equipo, reproducción del audio de las grabaciones de llamadas, guiones de llamada personalizados y traspaso inteligente según el sentimiento del cliente.",
                  "- Plan Scale: soporte prioritario 24/7 con respuesta humana el mismo día; las solicitudes de una persona o de soporte por el chat de la web se pasan al equipo.",
                ];
                const facts = isEs
                  ? "Datos del producto (usa SOLO estos; no inventes precios ni funciones):\n" + FACT_LINES_ES.join("\n")
                  : "Product facts (use ONLY these; do not invent prices or features):\n" + FACT_LINES_EN.join("\n");
                const guardrail = isEs
                  ? "Regla de honestidad: nunca afirmes que se envió o se enviará un texto, correo, llamada o mensaje a menos que el sistema realmente lo envíe. Si alguien deja un teléfono o correo para contacto, di que quedó anotado para nuestro equipo — no prometas detalles ni un horario. Nunca anuncies que le vas a enviar algo al dueño; si te piden que los contacten, confirma la nota y sigue adelante."
                  : "Honesty rule: never claim that a text, email, call, or message has been or will be sent unless the system actually sends it. If a visitor leaves a phone number or email for contact, say it has been noted for the team — do not promise specifics or a time. Never announce that you are sending something to the owner; if a visitor asks to be contacted, confirm the note and move on.";
                const sysPrompt = (isEs
                  ? "Eres ReceptionAI, recepcionista IA de un producto SaaS. Responde usando SOLO los datos del producto. Responde en 1-3 frases cortas (max ~250 caracteres). No uses preambulos como 'Como recepcionista IA'. No inventes precios ni funciones."
                  : "You are ReceptionAI, an AI receptionist for a SaaS product. Answer using ONLY the product facts. Reply in 1-3 short sentences (max ~250 characters). No preamble like 'As an AI receptionist'. Do not invent prices or features.") + "\n\n" + guardrail + "\n\n" + facts;
                const ctrl = new AbortController();
                const t = setTimeout(() => ctrl.abort(), 8000);
                const gRes = await fetch(
                  `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${apiKey}`,
                  { method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      system_instruction: { parts: [{ text: sysPrompt }] },
                      contents: [{ role: "user", parts: [{ text: message }] }],
                      generationConfig: { maxOutputTokens: 1024, temperature: 0.4 },
                    }), signal: ctrl.signal },
                );
                clearTimeout(t);
                if (gRes.ok) {
                  const data = await gRes.json() as any;
                  const raw = (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
                  if (raw) {
                    return new Response(JSON.stringify({ reply: capReply(raw) }),
                      { status: 200, headers: { "Content-Type": "application/json" } });
                  }
                  failReason = "gemini returned an empty reply";
                } else {
                  failReason = "gemini status=" + gRes.status;
                  console.error("[chat] gemini error: status=" + gRes.status + " ms=" + (Date.now() - startedAt));
                }
              } catch {
                failReason = "gemini network/abort";
                console.error("[chat] gemini error: status=network/abort ms=" + (Date.now() - startedAt));
              }
            }
            return new Response(JSON.stringify({ reply: fallback(failReason || "no gemini reply") }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Chat API]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ reply: "Something went wrong." }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }
        // ── Booking API — public web booking (no auth) ────────────
        if (pathname === "/api/booking/slots" && req.method === "GET") {
          try {
            const url = new URL(req.url);
            const requestedOrg = url.searchParams.get("org_id") || "";
            const date = url.searchParams.get("date") || "";
            const duration = parseInt(url.searchParams.get("duration") || "60", 10);

            if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
              return new Response(JSON.stringify({
                error: "Pick a date to see available times.", code: "invalid_date",
              }), { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({
                error: "Online booking is not available right now. Please call or email us and we will find a time.",
                code: "booking_unavailable", fallback: BOOKING_FALLBACK,
              }), { status: 503, headers: { "Content-Type": "application/json" } });
            }

            const sql = neon(dbUrl);
            const org = await resolveBookingOrgForRequest(sql, requestedOrg);
            if (!org) {
              return new Response(JSON.stringify({
                error: "We could not find the booking calendar for this page. Please call or email us and we will book you in.",
                code: "org_not_found", fallback: BOOKING_FALLBACK,
              }), { status: 404, headers: { "Content-Type": "application/json" } });
            }
            // A cancelled subscription past its last paid day takes the booking page offline.
            if (await orgServiceEndedFlag(org.id)) {
              return new Response(JSON.stringify({
                error: "Online booking for this business is closed. Please contact them directly.",
                code: "booking_closed", slots: [], fallback: BOOKING_FALLBACK,
              }), { status: 410, headers: { "Content-Type": "application/json" } });
            }

            const result = await getSlotsForDate(org.id, date, duration);
            if (result.closed) {
              return new Response(JSON.stringify({ date, slots: [], closed: true, ...(result.holiday ? { holiday: true } : {}) }),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ date, slots: result.slots, total: result.slots.length }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Booking Slots]", String(err).slice(0, 200));
            return new Response(JSON.stringify({
              error: "We could not load available times. Please call or email us and we will find a time.",
              code: "slots_failed", fallback: BOOKING_FALLBACK,
            }), { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

// ── Calendar Slots API (public) ─────────────────────────────
        if (pathname === "/api/calendar/slots" && req.method === "GET") {
          try {
            const url = new URL(req.url);
            const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
            const service = url.searchParams.get("service") || "General Service";
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({ slots: [] }),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }
            const sql = neon(dbUrl);

            // Get day of week (0=Sun, 6=Sat)
            const dayOfWeek = new Date(date + "T00:00:00").getDay();
            const days = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"];

            // Default slots: 9am-5pm, 30-min intervals
            const slots: string[] = [];
            const startHour = 9, endHour = 17;

            // Check business hours for first org that has them, or use defaults
            const bhRows = await sql`
              SELECT day_of_week, open_time, close_time, is_closed
              FROM business_hours WHERE day_of_week = ${days[dayOfWeek]} LIMIT 1
            `;

            let openHour = startHour, closeHour = endHour;
            if (bhRows[0] && !bhRows[0].is_closed) {
              openHour = parseInt(bhRows[0].open_time?.split(":")[0] || `${startHour}`);
              closeHour = parseInt(bhRows[0].close_time?.split(":")[0] || `${endHour}`);
            } else if (bhRows[0]?.is_closed) {
              return new Response(JSON.stringify({ slots: [], closed: true }),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }

            for (let h = openHour; h < closeHour; h++) {
              for (let m = 0; m < 60; m += 30) {
                const time = `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`;
                slots.push(time);
              }
            }

            return new Response(JSON.stringify({ date, service, slots, closed: false }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Calendar Slots]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ slots: [], error: "Failed to load slots" }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }

        if (pathname === "/api/booking" && req.method === "POST") {
          try {
            const body = await req.json() as {
              org_id?: string; name?: string; phone?: string; email?: string;
              date?: string; time?: string; service?: string; notes?: string;
            };
            const { org_id = "", name = "", phone = "", email = "",
                    date = "", time = "", service = "General Service", notes = "" } = body;

            if (!name || !phone || !date || !time) {
              return new Response(JSON.stringify({
                error: "Please fill in your name, phone number, date and time.", code: "missing_fields",
              }), { status: 400, headers: { "Content-Type": "application/json" } });
            }
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
              return new Response(JSON.stringify({
                error: "That date or time is not one we can book. Please pick a time again.", code: "invalid_slot",
              }), { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({
                error: "Online booking is not available right now. Please call or email us and we will book you in.",
                code: "booking_unavailable", fallback: BOOKING_FALLBACK,
              }), { status: 503, headers: { "Content-Type": "application/json" } });
            }

            const sql = neon(dbUrl);
            const org = await resolveBookingOrgForRequest(sql, org_id);
            if (!org) {
              return new Response(JSON.stringify({
                error: "We could not find the booking calendar for this page. Please call or email us and we will book you in.",
                code: "org_not_found", fallback: BOOKING_FALLBACK,
              }), { status: 404, headers: { "Content-Type": "application/json" } });
            }
            // A cancelled subscription past its last paid day takes the booking page offline.
            if (await orgServiceEndedFlag(org.id)) {
              return new Response(JSON.stringify({
                error: "Online booking for this business is closed. Please contact them directly.",
                code: "booking_closed", slots: [], fallback: BOOKING_FALLBACK,
              }), { status: 410, headers: { "Content-Type": "application/json" } });
            }
            const [hour, min] = time.split(":").map(Number);
            const endMin = hour * 60 + min + 60; // default 60 min
            const endTime = `${String(Math.floor(endMin/60)).padStart(2,"0")}:${String(endMin%60).padStart(2,"0")}`;

            // The picked date+time is a wall clock in the BUSINESS's timezone, so store the
            // real instant: convert it to UTC with the org tz (the same source the reminders
            // use) and record that tz on the row. Writing "YYYY-MM-DDTHH:MM" straight into a
            // timestamptz stored an 11:00 ET booking as 11:00Z — five hours off.
            const orgTz = await getOrgTimezone(org.id);
            const startUtc = zonedToUtc(date, time, orgTz);
            const endUtc = zonedToUtc(date, endTime, orgTz);

            // Create or find contact
            let contactId = "";
            const existing = await sql`
              SELECT id FROM contacts WHERE organization_id = ${org.id} AND phone = ${phone} LIMIT 1
            `;
            if (existing[0]) {
              contactId = existing[0].id;
            } else {
              const c = await sql`
                INSERT INTO contacts (id, organization_id, first_name, last_name, phone, email, created_at, updated_at)
                VALUES (gen_random_uuid(), ${org.id}, ${name}, '', ${phone}, ${email || null}, NOW(), NOW())
                RETURNING id
              `;
              contactId = c[0]?.id;
            }

            // Create appointment
            const appt = await sql`
              INSERT INTO appointments
                (id, organization_id, contact_id, title, start_time, end_time, timezone,
                 service_type, status, notes, created_at, updated_at)
              VALUES
                (gen_random_uuid(), ${org.id}, ${contactId},
                 ${service + " - " + name},
                 ${startUtc.toISOString()}, ${endUtc.toISOString()}, ${orgTz},
                 ${service}, 'confirmed', ${notes || null}, NOW(), NOW())
              RETURNING id
            `;
            const apptId = appt[0]?.id;
            if (apptId) syncAppointmentToGoogle(apptId).catch(() => {});

            // Send SMS confirmation
            const orgRow = await sql`
              SELECT pn.phone_number FROM phone_numbers pn
              WHERE pn.organization_id = ${org.id} AND pn.is_active = true LIMIT 1
            `;
            const orgPhone = orgRow[0]?.phone_number || "";

            // ── Customer confirmation + reminders ────────────────────
            // A web booking is the one place a caller leaves an email address, and email is
            // the channel that actually delivers today (texting is off unless the business
            // opted in). So the confirmation the voice line promises is really sent here, and
            // the reminder rows carry the address the cron emails.
            const orgName = String(org.name || "our team");
            if (apptId && email) {
              const mail = buildConfirmationEmail({
                customerName: name, service, date, time,
                orgName, orgPhone, lang: "en",
              });
              await deliverEmail(email, mail.subject, mail.body, "confirmation", org.id);
            }
            // ── Tell the business owner ──────────────────────────────────
            // The customer email above needs an address the customer typed; the owner always
            // has one (organizations.email, else the signup user), so this alert fires for
            // every booking. A failed or slow send must never fail or hold up the booking —
            // the appointment is already committed, so the error is logged and swallowed.
            if (apptId) {
              try {
                const mail = buildOwnerBookingEmail({
                  customerName: name, customerPhone: phone, customerEmail: email,
                  service, date, time, tz: orgTz, notes,
                });
                await sendEmailNotification(org.id, mail.subject, mail.body, "booking");
              } catch (err) {
                console.error("[Booking Owner Email]", String(err).slice(0, 160));
              }
            }
            if (apptId) {
              await scheduleRemindersInline({
                appointmentId: apptId, organizationId: org.id, customerName: name,
                customerPhone: phone, customerEmail: email || undefined,
                service, date, time, orgName, orgPhone, tz: orgTz, lang: "en",
              });
            }
            if (orgPhone && phone && (await smsEnabledForOrg(org.id))) {
              // Texting is a paid upgrade that is off by default: a text is attempted only for
              // a business that turned it on, so nothing is spent on a message the carrier
              // would throw away. Same wording, delivery-tracked (fire-and-forget).
              void sendSms(smsSenderForOrg(orgPhone), phone,
                `Hi ${name}, your appointment for ${service} on ${date} at ${time} is confirmed. We'll send a reminder before your visit. Questions? Call ${orgPhone}.`,
                "confirmation").catch(() => {});
            }

            return new Response(JSON.stringify({
              success: true,
              appointment: { id: appt[0]?.id, date, time, endTime, service, customerName: name },
            }), { status: 201, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Booking Create]", String(err).slice(0, 200));
            return new Response(JSON.stringify({
              error: "We could not save your booking. Please call or email us and we will book you in.",
              code: "booking_failed", fallback: BOOKING_FALLBACK,
            }), { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Reminders Cron ──────────────────────────────────────────
        // ── Reminders Cron ──────────────────────────────────────────
        // External-cron entry point; the same sweep also runs on the in-process timer.
        if (pathname === "/api/reminders/process" && req.method === "GET") {
          try {
            const cronSecret = process.env.CRON_SECRET || "receptionai-cron-secret-dev";
            // Accept secret via Authorization header OR ?secret= query param (for cron-job.org)
            const authHeader = req.headers.get("Authorization") || "";
            const token = authHeader.replace("Bearer ", "");
            const url = new URL(req.url);
            const querySecret = url.searchParams.get("secret") || "";
            const providedSecret = token || querySecret;

            if (providedSecret !== cronSecret) {
              return new Response(JSON.stringify({ error: "Unauthorized" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            // A cron tick is a natural heartbeat: drive the balance watchdog from it
            // too (internally throttled to ≤1 Telnyx call/hour, never awaited).
            void checkTelnyxBalance("reminders-cron").catch(() => {});

            const result = await processDueReminders();
            return new Response(JSON.stringify(result),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Reminders Cron]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ processed: 0, error: String(err).slice(0, 100) }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }
        // ── Auth: Login ──────────────────────────────────────────────
        if (pathname === "/api/auth/login" && req.method === "POST") {
          try {
            const body = await req.json() as { email?: string; password?: string };
            const { email = "", password = "" } = body;

            if (!email || !password) {
              return new Response(JSON.stringify({ error: "Email and password required" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            // Zod-style email validation
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              return new Response(JSON.stringify({ error: "Validation failed", details: [{ message: "Invalid email" }] }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              // Mock mode: accept demo credentials
              if (email === "demo@receptionai.com" && password === "demo1234") {
                const { SignJWT } = await import("jose");
                const secret = process.env.JWT_SECRET!;
                const token = await new SignJWT({
                  userId: "mock-user-1", organizationId: "mock-org-1", email, role: "owner",
                }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("24h")
                  .sign(new TextEncoder().encode(secret));

                return new Response(JSON.stringify({
                  token, user: { userId: "mock-user-1", organizationId: "mock-org-1", email, name: "Demo User", role: "owner", organizationName: "Demo Business" },
                }), { status: 200, headers: { "Content-Type": "application/json" } });
              }
              return new Response(JSON.stringify({ error: "Invalid email or password" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }

            const sql = neon(dbUrl);
            const row = await sql`
              SELECT u.id as user_id, u.organization_id, u.email, u.name, u.role, u.password_hash,
                     o.name as organization_name
              FROM users u
              INNER JOIN organizations o ON u.organization_id = o.id
              WHERE u.email = ${email}
              LIMIT 1
            `;

            const user = row[0] as any;
            if (!user || !user.password_hash) {
              return new Response(JSON.stringify({ error: "Invalid email or password" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }

            const bcrypt = await import("bcryptjs");
            const valid = await bcrypt.compare(password, user.password_hash);
            if (!valid) {
              return new Response(JSON.stringify({ error: "Invalid email or password" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }

            const { SignJWT } = await import("jose");
            const secret = process.env.JWT_SECRET!;
            const token = await new SignJWT({
              userId: user.user_id, organizationId: user.organization_id,
              email: user.email, role: user.role,
            }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("24h")
              .sign(new TextEncoder().encode(secret));

            return new Response(JSON.stringify({
              token, user: {
                userId: user.user_id, organizationId: user.organization_id,
                email: user.email, name: user.name, role: user.role,
                organizationName: user.organization_name,
              },
            }), { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Login]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Login failed" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Stripe Checkout ──────────────────────────────────────────
// ── Auth Register API ────────────────────────────────────────
        if (pathname === "/api/auth/register" && req.method === "POST") {
          try {
            const body = await req.json() as {
              name?: string; email?: string; password?: string;
              companyName?: string; industry?: string; timezone?: string;
            };
            const { name = "", email = "", password = "" } = body;
            if (!name || !email || !password) {
              return new Response(JSON.stringify({ error: "name, email, and password are required" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }
            if (password.length < 8) {
              return new Response(JSON.stringify({ error: "Password must be at least 8 characters" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({ error: "Database not configured" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }
            const sql = neon(dbUrl);

            // Check if email already exists
            const existing = await sql`SELECT id FROM users WHERE email = ${email} LIMIT 1`;
            if (existing[0]) {
              return new Response(JSON.stringify({ error: "Email already registered" }),
                { status: 409, headers: { "Content-Type": "application/json" } });
            }

            // Hash password (simple SHA-256 via Bun)
            const hasher = new Bun.CryptoHasher("sha256");
            hasher.update(password);
            const passwordHash = hasher.digest("hex");

            // Create org
            const companyName = body.companyName || name + "'s Business";
            const slug = companyName.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") + "-" + Math.random().toString(36).slice(2, 8);
            const orgResult = await sql`
              INSERT INTO organizations (id, name, slug, timezone)
              VALUES (gen_random_uuid(), ${companyName}, ${slug}, ${body.timezone || "America/New_York"})
              RETURNING id
            `;
            const orgId = orgResult[0]?.id;
            if (!orgId) throw new Error("Failed to create organization");

            // Create user
            const { SignJWT } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            const userResult = await sql`
              INSERT INTO users (id, organization_id, email, name, password_hash, role)
              VALUES (gen_random_uuid(), ${orgId}, ${email}, ${name}, ${passwordHash}, 'admin')
              RETURNING id, email, name, role
            `;
            const user = userResult[0];
            if (!user) throw new Error("Failed to create user");

            // Create default business hours
            for (let d = 0; d < 7; d++) {
              const isWeekend = d === 0 || d === 6;
              await sql`
                INSERT INTO business_hours (id, organization_id, day_of_week, open_time, close_time, is_closed)
                VALUES (gen_random_uuid(), ${orgId}, ${String(d)}, ${isWeekend ? "00:00" : "09:00"}, ${isWeekend ? "00:00" : "17:00"}, ${isWeekend})
              `;
            }

            // Generate JWT
            const token = await new SignJWT({ userId: user.id, email: user.email, organizationId: orgId, role: user.role })
              .setProtectedHeader({ alg: "HS256" })
              .setIssuedAt()
              .setExpirationTime("30d")
              .sign(new TextEncoder().encode(secKey));

            return new Response(JSON.stringify({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role, organizationId: orgId } }),
              { status: 201, headers: { "Content-Type": "application/json" } });

          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error("[Auth Register]", errMsg);
            return new Response(JSON.stringify({ error: "Registration failed", detail: errMsg }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        if (pathname === "/api/stripe/checkout" && req.method === "POST") {
          try {
            const body = await req.json() as {
              companyName?: string; email?: string; name?: string; plan?: string;
              useExistingNumber?: boolean; existingPhoneNumber?: string; password?: string;
              postalCode?: string;
            };
            const { companyName = "", email = "", name = "", plan = "",
                    useExistingNumber, existingPhoneNumber = "", password = "",
                    postalCode = "" } = body;

            if (!companyName || !email || !name || !plan) {
              return new Response(JSON.stringify({ error: "Missing required fields: companyName, email, name, plan" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const PRICE_IDS: Record<string, string> = {
              starter: "price_1TxrHbP7NtNpgQde64Zp1tgM",
              growth: "price_1TxrJCP7NtNpgQdeNBA9dxqn",
              scale: "price_1TxrKSP7NtNpgQdeh8Jh1P2Z",
            };
            const priceId = PRICE_IDS[plan];
            if (!priceId) {
              return new Response(JSON.stringify({ error: "Invalid plan. Choose starter, growth, or scale." }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const stripeKey = process.env.STRIPE_SECRET_KEY || "";
            if (!stripeKey) {
              return new Response(JSON.stringify({ error: "Stripe not configured" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }

            const proto = req.headers.get("x-forwarded-proto") || "https";
            const host = req.headers.get("host") || "www.receptionai.store";
            const baseUrl = `${proto}://${host}`;

            const params = new URLSearchParams({
              "customer_email": email,
              "mode": "subscription",
              "success_url": `${baseUrl}/signup/success?plan=${plan}&email=${encodeURIComponent(email)}&session_id={CHECKOUT_SESSION_ID}`,
              "cancel_url": `${baseUrl}/signup`,
              "line_items[0][price]": priceId,
              "line_items[0][quantity]": "1",
              "metadata[companyName]": companyName,
              "metadata[email]": email,
              "metadata[name]": name,
              "metadata[plan]": plan,
              "metadata[password]": password,
              "metadata[useExistingNumber]": String(!!useExistingNumber),
              "metadata[existingPhoneNumber]": existingPhoneNumber,
              // Where the business is: the webhook turns this into the org's timezone and the
              // area code its number is bought in.
              "metadata[postalCode]": postalCode,
              // Stripe collects the owner's mobile here so the setup step can pre-fill it. It is
              // never put in the checkout funnel as a second form — Stripe's own field does it.
              "phone_number_collection[enabled]": "true",
              "discounts[0][coupon]": "0JvBz6Xv",
              "subscription_data[metadata][companyName]": companyName,
            });

            const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${stripeKey}`,
                "Content-Type": "application/x-www-form-urlencoded",
              },
              body: params.toString(),
            });

            const session = await stripeRes.json() as any;
            if (session.error) {
              return new Response(JSON.stringify({ error: session.error.message || "Stripe checkout failed" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }

            return new Response(JSON.stringify({ url: session.url }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Stripe Checkout]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Internal server error" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Stripe webhook ──────────────────────────────────────────
        // Stripe posts every event here. The handler — signature check, exactly-once claim,
        // provisioning — lives in src/routes/api/stripe/webhook.ts and is delegated to
        // untouched: the signature is an HMAC over the exact bytes Stripe sent, so the body
        // must not be read, parsed or re-serialised before the handler sees it. (This path is
        // not a TanStack route, so the request never reaches the SSR handler below.)
        if (pathname === "/api/stripe/webhook" && req.method === "POST") {
          try {
            const { POST: stripeWebhook } = await import("./src/routes/api/stripe/webhook");
            return await stripeWebhook({ request: req });
          } catch (err) {
            console.error("[Stripe Webhook] handler unavailable:", String(err).slice(0, 300));
            return new Response(JSON.stringify({ error: "Webhook handler unavailable" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Stripe session status — what the thank-you page polls ────
        // A payment must produce an account even when the webhook is late (owner incident
        // 2026-11-20). This retrieves the checkout session from Stripe and, when it is paid, runs
        // the SAME provisioning function the webhook runs — safe to call twice, so the two paths
        // cannot make two accounts. It answers only paid / ready / businessName / firstName /
        // email / phoneNumber: the session metadata carries the customer's password and is never
        // echoed back.
        if (pathname === "/api/stripe/session-status" && req.method === "GET") {
          try {
            const { handleSessionStatus } = await import("./src/lib/stripe-session-status");
            return await handleSessionStatus(req);
          } catch (err) {
            console.error("[Stripe session-status] handler unavailable:", String(err).slice(0, 300));
            return new Response(JSON.stringify({ paid: false, ready: false, businessName: null, firstName: null, email: null, phoneNumber: null }),
              { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
          }
        }
        // ── Auth: Forgot Password ───────────────────────────────────
        if (pathname === "/api/auth/forgot-password" && req.method === "POST") {
          try {
            const body = await req.json() as { email?: string };
            const { email = "" } = body;

            // Always return same response (don't leak user existence)
            const response = { message: "If that email exists, we've sent a reset link." };

            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              return new Response(JSON.stringify(response),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }

            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              // Mock mode — always say success
              return new Response(JSON.stringify(response),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }

            const sql = neon(dbUrl);
            const users = await sql`
              SELECT id, email FROM users WHERE email = ${email} LIMIT 1
            `;

            if (users.length === 0) {
              return new Response(JSON.stringify(response),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }

            const user = users[0] as any;
            const { SignJWT } = await import("jose");
            const secret = process.env.JWT_SECRET!;
            const resetToken = await new SignJWT({
              userId: user.id, email: user.email, purpose: "password-reset",
            }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
              .sign(new TextEncoder().encode(secret));

            // Store reset token hash in DB for optional invalidation
            const bcrypt = await import("bcryptjs");
            const tokenHash = await bcrypt.hash(resetToken, 10);
            await sql`
              UPDATE users SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('reset_token_hash', ${tokenHash}::text, 'reset_token_expires', ${new Date(Date.now() + 3600000).toISOString()}::text)
              WHERE id = ${user.id}
            `;

            // Send email
            const baseUrl = (req.headers.get("x-forwarded-proto") || "https") + "://" +
                            (req.headers.get("host") || "receptionai.store");
            const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;

            console.log(`[Password Reset] Token generated for ${email}`);
            console.log(`[Password Reset] URL: ${resetUrl}`);

            // Send asynchronously — don't block response
            const { sendEmail } = await import("./src/lib/email");
            sendEmail(email, "Reset your ReceptionAI password",
              `Click this link to reset your password:\n\n${resetUrl}\n\nThis link expires in 1 hour. If you didn't request this, ignore this email.`);

            return new Response(JSON.stringify(response),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Forgot Password]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ message: "If that email exists, we've sent a reset link." }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }

        // ── Auth: Reset Password ────────────────────────────────────
        if (pathname === "/api/auth/reset-password" && req.method === "POST") {
          try {
            const body = await req.json() as { token?: string; password?: string };
            const { token = "", password = "" } = body;

            if (!token || !password) {
              return new Response(JSON.stringify({ error: "Token and password are required" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            if (password.length < 6) {
              return new Response(JSON.stringify({ error: "Password must be at least 6 characters" }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            // Verify JWT
            const { jwtVerify } = await import("jose");
            const secret = process.env.JWT_SECRET!;
            let payload: any;
            try {
              const result = await jwtVerify(token, new TextEncoder().encode(secret));
              payload = result.payload;
              if (payload.purpose !== "password-reset") throw new Error("Invalid purpose");
            } catch {
              return new Response(JSON.stringify({ error: "Invalid or expired reset link. Request a new one." }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }

            const userId = payload.userId as string;
            const dbUrl = process.env.DATABASE_URL;
            if (!dbUrl) {
              return new Response(JSON.stringify({ message: "Password updated successfully. Go to login." }),
                { status: 200, headers: { "Content-Type": "application/json" } });
            }

            // Hash new password and update
            const bcrypt = await import("bcryptjs");
            const passwordHash = await bcrypt.hash(password, 12);
            const sql = neon(dbUrl);
            await sql`
              UPDATE users SET password_hash = ${passwordHash}, updated_at = NOW() WHERE id = ${userId}
            `;

            return new Response(JSON.stringify({ message: "Password updated successfully. Go to login." }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Reset Password]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }


        // ── Stripe Customer Portal ───────────────────────────────────
        if (pathname === "/api/stripe/portal" && req.method === "POST") {
          try {
            const authHeader = req.headers.get("Authorization") || "";
            const t = authHeader.replace("Bearer ", "");
            if (!t) {
              return new Response(JSON.stringify({ error: "Authentication required" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const { jwtVerify } = await import("jose");
            const secKey = process.env.JWT_SECRET!;
            let payload: any;
            try {
              const r = await jwtVerify(t, new TextEncoder().encode(secKey));
              payload = r.payload;
            } catch {
              return new Response(JSON.stringify({ error: "Invalid token" }),
                { status: 401, headers: { "Content-Type": "application/json" } });
            }
            const orgId = payload.organizationId as string;
            const stripeKey = process.env.STRIPE_SECRET_KEY || "";
            if (!stripeKey) {
              return new Response(JSON.stringify({ error: "Stripe not configured" }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }
            const dbUrl = process.env.DATABASE_URL;
            let custId = "";
            if (dbUrl) {
              const sql = neon(dbUrl);
              try { const rows = await sql`SELECT stripe_customer_id FROM organizations WHERE id = ${orgId} LIMIT 1`; custId = rows[0]?.stripe_customer_id || ""; } catch { /* column may not exist */ }
            }
            if (!custId) {
              return new Response(JSON.stringify({ error: "No Stripe customer found." }),
                { status: 400, headers: { "Content-Type": "application/json" } });
            }
            const proto = req.headers.get("x-forwarded-proto") || "https";
            const host = req.headers.get("host") || "receptionai.store";
            const returnUrl = proto + "://" + host + "/dashboard/billing";
            const stripeRes = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
              method: "POST",
              headers: { Authorization: "Bearer " + stripeKey, "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ customer: custId, return_url: returnUrl }),
            });
            const session = await stripeRes.json() as any;
            if (session.error) {
              return new Response(JSON.stringify({ error: session.error.message }),
                { status: 500, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ url: session.url }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          } catch (err) {
            console.error("[Stripe Portal]", String(err).slice(0, 200));
            return new Response(JSON.stringify({ error: "Internal server error" }),
              { status: 500, headers: { "Content-Type": "application/json" } });
          }
        }
        // Redirect /success to /signup/success
        if (pathname === "/success") {
          const qs = new URL(req.url).search || "";
          return new Response(null, {
            status: 302,
            headers: { "Location": "/signup/success" + qs },
          });
        }
        // Static + SSR
        if (pathname !== "/") {
          const file = Bun.file(CLIENT_DIR + pathname);
          if (await file.exists()) return new Response(file);
        }
        // IOS FIX: injected CSS for input visibility — DO NOT REMOVE. See WORKFLOW.md.
        const srrRes = await (handler as any).fetch(req);
        const ct = srrRes.headers.get("content-type") || "";
        if (ct.includes("text/html")) {
          const html = await srrRes.text();
          const fixCSS = "<style>html{color-scheme:light!important}input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]),textarea,select{color:#111827!important;-webkit-text-fill-color:#111827!important;background-color:#fff!important}input::placeholder,textarea::placeholder{color:#9ca3af!important;-webkit-text-fill-color:#9ca3af!important;opacity:1!important}</style>";
          const injected = html.replace("</head>", fixCSS + "</head>");
          const hdrs = new Headers(srrRes.headers);
          return new Response(injected, { status: srrRes.status, headers: hdrs });
        }
        return srrRes;
      },
    });
    break;
  } catch (err) {
    if (attempt >= 10) throw err;
    await Bun.sleep(200);
  }
}

// ── Graceful shutdown & memory monitoring ─────────────────────────

const shutdown = () => {
  console.log(`\n[Shutdown] Cleaning up...`);
  console.log(`  Active calls: ${calls.size}`);
  console.log(`  Pending hangups: ${pendingHangups.size}`);
  console.log(`  Callback states: ${callbackStates.size}`);
  calls.clear();
  pendingHangups.clear();
  pendingCallbacks.clear();
  callbackStates.clear();
  console.log("[Shutdown] Done.");
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Periodic memory logging (every 5 minutes)
setInterval(() => {
  const mem = process.memoryUsage();
  console.log(`[Memory] RSS: ${(mem.rss / 1024 / 1024).toFixed(1)}MB, Heap: ${(mem.heapUsed / 1024 / 1024).toFixed(1)}/${(mem.heapTotal / 1024 / 1024).toFixed(1)}MB, Calls: ${calls.size}`);
}, 5 * 60 * 1000);

console.log(`team-site serving on http://${HOST}:${String(PORT)}`);
