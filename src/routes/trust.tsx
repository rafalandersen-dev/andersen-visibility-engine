import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { LEGAL_IDENTITY } from "@/lib/legal";
import { CONTENT_LANGUAGE_OPTIONS } from "@/lib/content-languages";
import { uiLanguageListEnglish } from "@/i18n/ui-languages";

export const Route = createFileRoute("/trust")({
  head: () => ({
    meta: [
      { title: "EU Trust Centre — Milo Growth" },
      {
        name: "description",
        content:
          "How Milo Growth handles GDPR, AI transparency, human review and honest publishing for European small businesses.",
      },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/trust" }],
  }),
  component: TrustPage,
});

function TrustPage() {
  return (
    <LegalPage
      title="EU Trust Centre"
      lastUpdated="28 December 2026"
      intro="How Milo handles public website checks, workspace data, AI-assisted content and publishing decisions."
    >
      <LegalSection heading="Website checks and workspace data">
        <p>
          {LEGAL_IDENTITY.operator} operates Milo. You can check pasted homepage text in your
          browser. Where URL scanning is enabled, Cloudflare verifies requests and Google Gemini may
          analyse public page text. Visitors scanning the same page in the same language can receive
          a cached report for up to 24 hours. Save a suggested action to your workspace only if you
          want to keep it there.
        </p>
        <p>
          See the <Link to="/privacy">Privacy Policy</Link> for data retention and your rights, and
          the <Link to="/subprocessors">provider list</Link> for the services involved.
        </p>
      </LegalSection>

      <LegalSection heading="AI transparency (EU AI Act readiness)">
        <p>
          Milo uses AI to draft content, suggest opportunities and analyse your site. We are
          explicit about that: drafts are labelled as AI-assisted, and our{" "}
          <Link to="/ai-disclaimer">AI disclaimer</Link> describes the limits. Nothing Milo writes
          is presented as human-authored when it is not, and you stay the author of record for what
          you approve and publish.
        </p>
      </LegalSection>

      <LegalSection heading="A human approves before anything ships">
        <p>
          By default, Milo never publishes on its own. Content moves through an explicit approval
          step, and even the monthly autopilot can be set to &quot;approve first&quot;, where drafts
          wait for your go-ahead. Quality and safety checks (readiness scoring, health-claim and
          sensitive-topic warnings) surface issues before you press publish.
        </p>
      </LegalSection>

      <LegalSection heading="Honest reporting — verified, not claimed">
        <p>
          Milo only reports a piece as &quot;live&quot; after it verifies the page on your site, and
          partner links in the Link Growth Network only earn a &quot;Live&quot; badge after Milo
          fetches the partner page and finds the actual link — and the badge is removed if the link
          later disappears. Your monthly proof report counts only verified results. No vanity
          metrics.
        </p>
      </LegalSection>

      <LegalSection heading="No link farms">
        <p>
          The Link Growth Network is opt-in and relevance-first: partners are only suggested when
          your topics genuinely overlap, nothing is ever auto-placed on anyone&apos;s site, and
          contact details are retracted from partner suggestions if you pause your listing.
        </p>
      </LegalSection>

      <LegalSection heading="Where your data lives">
        <p>
          Workspace data is stored with our managed cloud provider (see{" "}
          <Link to="/subprocessors">subprocessors</Link>). Publishing secrets stay server-side and
          are never exposed to the browser. Details of our current practices are on the{" "}
          <Link to="/security">Security</Link> page.
        </p>
      </LegalSection>

      <LegalSection heading="Multilingual by design">
        <p>
          Milo&apos;s interface is currently available in {uiLanguageListEnglish()}. Content can be
          generated in all {CONTENT_LANGUAGE_OPTIONS.length} official EU languages, because European
          small businesses do not operate in one language. Quality review for each language
          continues during the beta, so review generated text before publishing.
        </p>
      </LegalSection>

      <LegalSection heading="Questions">
        <p>
          Data protection or trust questions:{" "}
          <a href={`mailto:${LEGAL_IDENTITY.supportEmail}`}>{LEGAL_IDENTITY.supportEmail}</a>.
          Security reports:{" "}
          <a href={`mailto:${LEGAL_IDENTITY.securityEmail}`}>{LEGAL_IDENTITY.securityEmail}</a>.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
