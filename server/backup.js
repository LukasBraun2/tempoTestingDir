/**
 * Weekly email backup of all time logs.
 *
 * Every Sunday at 11:59:59 PM Pacific, emails a CSV (same format as the admin
 * export) of every log that started after the previous Sunday 11:59:59 PM, up
 * to and including this one. All comparisons use Pacific wall-clock time, so
 * neither the server's own timezone nor daylight saving can shift the window.
 *
 * Off unless BACKUP_EMAIL_TO is set, plus either
 *   BREVO_API_KEY + BACKUP_EMAIL_FROM  (sent over HTTPS; works where hosts block mail ports)
 *   SMTP_USER + SMTP_PASS              (sent over SMTP; Gmail by default)
 */
const zlib       = require("zlib");
const nodemailer = require("nodemailer");

const DAY = 86400000, WEEK = 7 * DAY;
const RETRY_MS = 15 * 60 * 1000;
const MAX_CHECK_MS = 5 * 60 * 1000; // re-check the clock regularly; never trust one week-long timer
const LOCK_ID = 7235959;            // arbitrary; stops two server instances sending the same backup
const GZIP_OVER = 10 * 1024 * 1024;

// "Wall" values are Pacific wall-clock fields encoded as if they were UTC ms.
const wallStr = w => new Date(w).toISOString().slice(0, 19);

// The most recent Sunday 23:59:59 at or before the given wall-clock time.
function latestCutoff(wallNow) {
  const d = new Date(wallNow);
  const cut = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay(), 23, 59, 59);
  return cut <= wallNow ? cut : cut - WEEK;
}

function createWeeklyBackup({ pool, entriesToCsv, parseRow, wallTime, zoneOffsetMs, wallToInstants, zone, env = process.env, now = Date.now }) {
  const to = env.BACKUP_EMAIL_TO, user = env.SMTP_USER, pass = env.SMTP_PASS;
  const apiKey = (env.BREVO_API_KEY || "").trim(), from = (env.BACKUP_EMAIL_FROM || "").trim();
  const toInstant = wall => wallToInstants(wall, zone).instants[0];
  const port = Number(env.SMTP_PORT) || 465;
  const host = env.SMTP_HOST || "smtp.gmail.com";

  async function init() {
    await pool.query(`CREATE TABLE IF NOT EXISTS backup_runs (
      cutoff TEXT PRIMARY KEY, sent_at BIGINT NOT NULL, entries INTEGER NOT NULL, late INTEGER NOT NULL)`);
  }

  // `week`: logs that started inside the window.
  // `late`: logs that started earlier but were only saved during this window
  // (timer left running past the cutoff, or typed in afterwards), so last
  // week's email couldn't have had them.
  async function collect(db, cut) {
    const prev = cut - WEEK;
    const ymd = w => wallStr(w).slice(0, 10);
    const savedAfter = toInstant(prev) - 60000; // 1 min overlap: a duplicate is better than a gap
    const { rows } = await db.query(
      `SELECT e.*, u.name AS user_name, u.email AS user_email
       FROM entries e LEFT JOIN users u ON u.id = e.uid
       WHERE (left(e.start, 10) COLLATE "C" BETWEEN $1 AND $2) OR e.created > $3`,
      [ymd(prev - 2 * DAY), ymd(cut + 2 * DAY), savedAfter] // padded; exact match is below
    );
    const week = [], late = [];
    for (const row of rows) {
      const start = wallTime(row.start);
      const entry = { ...parseRow(row), userName: row.user_name, userEmail: row.user_email };
      if (start > prev && start <= cut) week.push(entry);
      else if (start <= prev && Number(row.created) > savedAfter && Number(row.created) <= toInstant(cut)) late.push(entry);
    }
    const newest = (a, b) => wallTime(b.start) - wallTime(a.start);
    return { week: week.sort(newest), late: late.sort(newest) };
  }

  function attachment(name, entries) {
    const csv = Buffer.from(entriesToCsv(entries), "utf8");
    return csv.length > GZIP_OVER
      ? { filename: `${name}.csv.gz`, content: zlib.gzipSync(csv), contentType: "application/gzip" }
      : { filename: `${name}.csv`, content: csv, contentType: "text/csv" };
  }

  async function send(cut, { week, late }) {
    const day = w => new Date(w).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });
    const tag = wallStr(cut).slice(0, 10);
    const hours = (week.reduce((s, e) => s + (Number(e.duration) || 0), 0) / 3600).toFixed(2);
    const attachments = [attachment(`time_logs_week_ending_${tag}`, week)];
    let text = `Time logs from ${day(cut - WEEK)} 11:59:59 PM to ${day(cut)} 11:59:59 PM (Pacific).\n\n` +
      `Logs: ${week.length}\nStudents: ${new Set(week.map(e => e.uid)).size}\nTotal hours: ${hours}\n`;
    if (late.length) {
      attachments.push(attachment(`late_logs_week_ending_${tag}`, late));
      text += `\nAlso attached: ${late.length} older log(s) that were only saved this week, so earlier backups may not have them.\n`;
    }
    const mail = { subject: `Time log backup: week ending ${day(cut)}`, text, attachments };
    await (apiKey ? sendViaBrevo(mail) : sendViaSmtp(mail));
  }

  async function sendViaBrevo({ subject, text, attachments }) {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: from, name: "Time log backup" },
        to: to.split(",").map(e => ({ email: e.trim() })).filter(e => e.email),
        subject, textContent: text,
        attachment: attachments.map(a => ({ name: a.filename, content: a.content.toString("base64") })),
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`Brevo refused it (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }

  async function sendViaSmtp(mail) {
    const transport = nodemailer.createTransport({
      host, port, secure: port === 465, requireTLS: port !== 465 && host !== "localhost",
      auth: { user, pass }, connectionTimeout: 30000, socketTimeout: 120000,
    });
    try { await transport.sendMail({ from: from || user, to, ...mail }); }
    catch (err) { throw new Error(`${err.message || err.code} (mail server ${host}, port ${port})`); }
    finally { transport.close(); }
  }

  // Sends every backup that is due and not yet recorded, oldest first, so one
  // missed because the server was down or restarting goes out afterwards.
  async function runDue() {
    const latest = latestCutoff(now() + zoneOffsetMs(now(), zone));
    const client = await pool.connect();
    const onError = err => console.error("Backup database connection error:", err.message);
    client.on("error", onError);
    let locked = false, failed = null;
    try {
      ({ rows: [{ locked }] } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [LOCK_ID]));
      if (!locked) return;
      const { rows: [{ last }] } = await client.query(`SELECT MAX(cutoff COLLATE "C") AS last FROM backup_runs`);
      let cut = last ? Date.parse(last + "Z") + WEEK : latest;
      for (; cut <= latest; cut += WEEK) {
        const data = await collect(client, cut);
        await send(cut, data);
        await client.query("INSERT INTO backup_runs (cutoff, sent_at, entries, late) VALUES ($1,$2,$3,$4)",
          [wallStr(cut), Date.now(), data.week.length, data.late.length]);
        console.log(`✅  Backup emailed for week ending ${wallStr(cut)} Pacific (${data.week.length} logs, ${data.late.length} late).`);
      }
    } catch (err) { failed = err; throw err; }
    finally {
      if (locked && !failed) await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(err => { failed = err; });
      client.removeListener("error", onError);
      client.release(failed || undefined); // discarding a failed connection also frees the lock
    }
  }

  function msUntilNext() {
    const next = latestCutoff(now() + zoneOffsetMs(now(), zone)) + WEEK;
    return Math.max(toInstant(next) - now(), 0) + 5;
  }

  async function start() {
    if (apiKey && !from) {
      console.warn("⚠️  Weekly email backup is OFF. BREVO_API_KEY also needs BACKUP_EMAIL_FROM (a sender verified in Brevo).");
      return;
    }
    if (!to || !(apiKey || (user && pass))) {
      console.warn("⚠️  Weekly email backup is OFF. Set BACKUP_EMAIL_TO, plus BREVO_API_KEY and BACKUP_EMAIL_FROM (or SMTP_USER and SMTP_PASS).");
      return;
    }
    console.log(`📧  Weekly email backup is ON (sending ${apiKey ? "with Brevo over HTTPS" : `through ${host}, port ${port}`}).`);
    const loop = async () => {
      let wait = MAX_CHECK_MS;
      try { await init(); await runDue(); }
      catch (err) { console.error("❌  Weekly backup failed, will retry:", err.message); wait = RETRY_MS; }
      setTimeout(loop, Math.min(wait, msUntilNext()));
    };
    loop();
  }

  return { init, collect, runDue, start, msUntilNext };
}

module.exports = { createWeeklyBackup, latestCutoff, wallStr };
