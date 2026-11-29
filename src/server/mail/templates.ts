import type { Locale } from "@/i18n/config";
import type { Community } from "@/server/db/schema";
import { env } from "@/server/env";
import { mailBrandColors } from "@/lib/brand";
import { escapeHtml, mailButton, mailLayout, neutralBrand, type MailBrand, type MailMessage } from "./mailer";

type Ctx = { appName: string; appUrl: string; locale: Locale; brand: MailBrand };

/**
 * Sender context for a mail of one community. The logo is linked from the main host: its purpose
 * makes it public there, whichever host the community itself is served under.
 */
export function mailContext(community: Pick<Community, "name" | "logoMediaId" | "theme"> | undefined, locale: Locale): Ctx {
  const appUrl = env.APP_URL.replace(/\/$/, "");
  if (!community) return { appName: "AI-Up", appUrl, locale, brand: neutralBrand("AI-Up") };
  return {
    appName: community.name,
    appUrl,
    locale,
    brand: {
      appName: community.name,
      logoUrl: community.logoMediaId ? `${appUrl}/api/files/${community.logoMediaId}` : null,
      colors: mailBrandColors(community.theme.primaryColor),
    },
  };
}

const t = {
  de: {
    magicSubject: (app: string) => `Dein Anmeldelink für ${app}`,
    magicTitle: "Anmelden",
    magicBody: (app: string) => `Klicke auf den Button, um dich bei ${app} anzumelden. Der Link ist 15 Minuten gültig und kann nur einmal verwendet werden.`,
    magicButton: "Jetzt anmelden",
    magicFooter: "Wenn du diese Anmeldung nicht angefordert hast, kannst du diese E-Mail ignorieren.",
    approvedSubject: (app: string) => `Dein Zugang zu ${app} ist freigeschaltet`,
    approvedTitle: "Willkommen!",
    approvedBody: (app: string) => `Dein Konto bei ${app} wurde freigeschaltet. Melde dich jetzt mit dem Button an – du erhältst danach jederzeit einen neuen Anmeldelink per E-Mail.`,
    approvedButton: "Anmelden",
    pendingAdminSubject: (app: string) => `Neue Registrierung bei ${app}`,
    pendingAdminTitle: "Neue Registrierung wartet auf Freigabe",
    pendingAdminBody: (name: string, email: string) => `${name} (${email}) hat sich registriert und wartet auf die Freigabe.`,
    pendingAdminButton: "Mitglieder verwalten",
    communityRequestSubject: (app: string) => `Bestätige deine neue Community bei ${app}`,
    communityRequestTitle: "Community bestätigen",
    communityRequestBody: (app: string) => `Du möchtest bei ${app} eine neue Community anlegen. Klicke auf den Button und bestätige deine Angaben. Der Link ist 24 Stunden gültig.`,
    communityRequestButton: "Angaben prüfen und anlegen",
    communityRequestFooter: "Wenn du das nicht warst, kannst du diese E-Mail ignorieren. Ohne Bestätigung wird nichts angelegt.",
    callInviteSubject: (name: string) => `${name} lädt dich zu einem Call ein`,
    callInviteTitle: "Einladung zu einem Call",
    callInviteBody: (name: string, app: string) => `${name} hat dich bei ${app} zu einem privaten Call eingeladen:`,
    callInviteLive: "Der Call läuft gerade.",
    callInviteReady: "Der Call startet gleich.",
    callInviteButton: "Zum Call",
    callInviteFooter: "Du bekommst diese E-Mail, weil dich ein Mitglied deiner Community eingeladen hat. Den Call sehen nur Eingeladene.",
    fallback: "Falls der Button nicht funktioniert, kopiere diesen Link in deinen Browser:",
  },
  en: {
    magicSubject: (app: string) => `Your sign-in link for ${app}`,
    magicTitle: "Sign in",
    magicBody: (app: string) => `Click the button to sign in to ${app}. The link is valid for 15 minutes and can be used once.`,
    magicButton: "Sign in now",
    magicFooter: "If you did not request this sign-in, you can safely ignore this e-mail.",
    approvedSubject: (app: string) => `Your access to ${app} has been approved`,
    approvedTitle: "Welcome!",
    approvedBody: (app: string) => `Your account at ${app} has been approved. Use the button to sign in – you will receive a fresh sign-in link by e-mail whenever you need one.`,
    approvedButton: "Sign in",
    pendingAdminSubject: (app: string) => `New registration at ${app}`,
    pendingAdminTitle: "New registration awaiting approval",
    pendingAdminBody: (name: string, email: string) => `${name} (${email}) registered and is waiting for approval.`,
    pendingAdminButton: "Manage members",
    communityRequestSubject: (app: string) => `Confirm your new community at ${app}`,
    communityRequestTitle: "Confirm your community",
    communityRequestBody: (app: string) => `You would like to create a new community at ${app}. Use the button to check your details and confirm them. The link is valid for 24 hours.`,
    communityRequestButton: "Check details and create",
    communityRequestFooter: "If this was not you, you can safely ignore this e-mail. Nothing is created without confirmation.",
    callInviteSubject: (name: string) => `${name} invites you to a call`,
    callInviteTitle: "Invitation to a call",
    callInviteBody: (name: string, app: string) => `${name} invited you to a private call at ${app}:`,
    callInviteLive: "The call is running right now.",
    callInviteReady: "The call is about to start.",
    callInviteButton: "Join the call",
    callInviteFooter: "You are receiving this e-mail because a member of your community invited you. Only invited people can see the call.",
    fallback: "If the button does not work, copy this link into your browser:",
  },
} as const;

function linkFallback(locale: Locale, url: string) {
  return `<p style="font-size:12px;color:#6b7280;">${t[locale].fallback}<br><span style="word-break:break-all;">${escapeHtml(url)}</span></p>`;
}

export function magicLinkMail(ctx: Ctx, to: string, url: string): MailMessage {
  const s = t[ctx.locale];
  return {
    to,
    subject: s.magicSubject(ctx.appName),
    text: `${s.magicBody(ctx.appName)}\n\n${url}\n\n${s.magicFooter}`,
    html: mailLayout({
      brand: ctx.brand,
      title: s.magicTitle,
      bodyHtml: `<p>${escapeHtml(s.magicBody(ctx.appName))}</p>${mailButton(url, s.magicButton, ctx.brand.colors)}${linkFallback(ctx.locale, url)}`,
      footer: s.magicFooter,
    }),
  };
}

/**
 * Deliberately without the community's name or any other form input: the form takes any address, so
 * whatever it printed here could be used to send someone text of the sender's choosing from our domain.
 */
export function communityRequestMail(ctx: Ctx, to: string, url: string): MailMessage {
  const s = t[ctx.locale];
  return {
    to,
    subject: s.communityRequestSubject(ctx.appName),
    text: `${s.communityRequestBody(ctx.appName)}\n\n${url}\n\n${s.communityRequestFooter}`,
    html: mailLayout({
      brand: ctx.brand,
      title: s.communityRequestTitle,
      bodyHtml: `<p>${escapeHtml(s.communityRequestBody(ctx.appName))}</p>${mailButton(url, s.communityRequestButton, ctx.brand.colors)}${linkFallback(ctx.locale, url)}`,
      footer: s.communityRequestFooter,
    }),
  };
}

export function accountApprovedMail(ctx: Ctx, to: string, loginUrl: string): MailMessage {
  const s = t[ctx.locale];
  return {
    to,
    subject: s.approvedSubject(ctx.appName),
    text: `${s.approvedBody(ctx.appName)}\n\n${loginUrl}`,
    html: mailLayout({
      brand: ctx.brand,
      title: s.approvedTitle,
      bodyHtml: `<p>${escapeHtml(s.approvedBody(ctx.appName))}</p>${mailButton(loginUrl, s.approvedButton, ctx.brand.colors)}${linkFallback(ctx.locale, loginUrl)}`,
    }),
  };
}

/** `reviewUrl` already points into the right community (see domain/communities.ts communityUrl). */
export function pendingMemberAdminMail(ctx: Ctx, to: string, member: { name: string; email: string; registrationMessage?: string | null }, reviewUrl?: string): MailMessage {
  const s = t[ctx.locale];
  const url = reviewUrl ?? `${ctx.appUrl}/admin/members?status=pending`;
  return {
    to,
    subject: s.pendingAdminSubject(ctx.appName),
    text: `${s.pendingAdminBody(member.name, member.email)}\n\n${url}`,
    html: mailLayout({
      brand: ctx.brand,
      title: s.pendingAdminTitle,
      bodyHtml: `<p>${escapeHtml(s.pendingAdminBody(member.name, member.email))}</p>${mailButton(url, s.pendingAdminButton, ctx.brand.colors)}`,
    }),
  };
}

const replyFooter = {
  de: (form: string, app: string) => `Du erhältst diese E-Mail, weil diese Adresse im Formular „${form}“ von ${app} angegeben und eine Antwort per E-Mail gewünscht wurde. Wenn du das nicht warst, kannst du sie ignorieren – es folgt keine weitere.`,
  en: (form: string, app: string) => `You are receiving this e-mail because this address was entered in the form “${form}” of ${app} and an answer by e-mail was requested. If this was not you, you can ignore it – no further mail will follow.`,
} as const;

/**
 * Answer of a workflow to someone who sent something in through a public form
 * (docs/externe-formulare.md 6). The text comes from the workflow; it is shown as plain paragraphs,
 * never as markup, and the footer always says where the mail comes from.
 */
export function submissionReplyMail(ctx: Ctx, to: string, mail: { subject: string; body: string; formTitle: string }): MailMessage {
  const subject = mail.subject.replace(/[\r\n]+/g, " ").trim().slice(0, 150) || ctx.appName;
  const body = mail.body.trim().slice(0, 10000);
  const footer = replyFooter[ctx.locale](mail.formTitle, ctx.appName);
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return { to, subject, text: `${body}\n\n--\n${footer}`, html: mailLayout({ brand: ctx.brand, title: subject, bodyHtml: paragraphs, footer }) };
}

/**
 * Invitation to a private call (docs/private-calls.md 5.6). Inviter name and call title are free text
 * of a member, so both are flattened to one line and escaped; recipients are only active members of
 * the same community, and the sender side limits how many of these go out per day.
 */
export function callInviteMail(ctx: Ctx, to: string, call: { inviterName: string; title: string; live: boolean; url: string }): MailMessage {
  const s = t[ctx.locale];
  const name = oneLine(call.inviterName, 80);
  const title = oneLine(call.title, 120);
  const state = call.live ? s.callInviteLive : s.callInviteReady;
  return {
    to,
    subject: s.callInviteSubject(name),
    text: `${s.callInviteBody(name, ctx.appName)}\n\n${title}\n${state}\n\n${call.url}\n\n${s.callInviteFooter}`,
    html: mailLayout({
      brand: ctx.brand,
      title: s.callInviteTitle,
      bodyHtml: `<p>${escapeHtml(s.callInviteBody(name, ctx.appName))}</p><p style="font-size:18px;font-weight:600;margin:16px 0 4px;">${escapeHtml(title)}</p><p style="color:#6b7280;margin:0;">${escapeHtml(state)}</p>${mailButton(call.url, s.callInviteButton, ctx.brand.colors)}${linkFallback(ctx.locale, call.url)}`,
      footer: s.callInviteFooter,
    }),
  };
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
