import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { LEGAL_IDENTITY } from "@/lib/legal";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy Policy — Milo Growth" },
      {
        name: "description",
        content: "Privacy Policy for Milo Growth — what we collect and how we use it.",
      },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/privacy" }],
  }),
  component: PrivacyPage,
});

function PrivacyPage() {
  const supportLink = (
    <a className="underline underline-offset-4" href={`mailto:${LEGAL_IDENTITY.supportEmail}`}>
      {LEGAL_IDENTITY.supportEmail}
    </a>
  );

  return (
    <LegalPage
      title="Privacy Policy"
      lastUpdated="28 December 2026"
      intro="The homepage text check runs in your browser. The optional website scan sends a public page address to Milo. This policy explains what happens in each case and how to ask about your data."
    >
      <LegalSection heading="Who operates Milo">
        <p>
          {LEGAL_IDENTITY.legalName}, based in {LEGAL_IDENTITY.address}, operates Milo Growth. We
          are the data controller for the public scanner. Contact {supportLink} about your account,
          a public scan or a privacy request, even if you have never used Milo.
        </p>
      </LegalSection>

      <LegalSection heading="Checking homepage text">
        <p>
          The text checker analyses pasted text, business name and service area on your device. If
          you continue to project setup, Milo passes along a code for the suggested task. Your
          pasted text stays in the browser.
        </p>
      </LegalSection>

      <LegalSection heading="Scanning a public website">
        <p>
          The scanner is for business users aged 18 or older in a{" "}
          <a
            className="underline underline-offset-4"
            href="https://ai.google.dev/gemini-api/docs/available-regions"
          >
            supported region
          </a>
          . Before scanning, make sure you have permission to scan the public business page and have
          given this notice to anyone whose personal information appears there. Do not submit pages
          or links containing private or sensitive information or sign-in tokens.
        </p>
        <p>
          If someone scans a page that names you, we may obtain your name, role or work contact
          details from that public page. These details may appear in the text sent for analysis and
          in the resulting report. Other people who request the same page in the same language may
          receive that report for up to 24 hours.
        </p>
        <ol className="list-decimal space-y-2 pl-5">
          <li>
            Cloudflare Turnstile checks browser and connection signals when the scanner loads.
            Cloudflare acts on our behalf to stop bots and as a separate controller when it uses
            signals to improve bot detection. On submission, Milo’s Cloudflare Worker receives the
            URL, language, IP address and verification token. It sends the token and IP address to
            Cloudflare for validation.
          </li>
          <li>
            Milo removes the query string and fragment from the submitted address before fetching
            the page. The site receives a request from the scanner.
          </li>
          <li>
            For a new report, Milo may send a text excerpt, headings, title, description, page
            signals and the requested language to Google’s paid Gemini API. If the reply is
            unavailable or incomplete, Milo can estimate readiness from the page itself.
          </li>
          <li>
            The scanner caches the report in Supabase, including the page address and path, scan
            time, findings and suggestions. Its database excludes the raw IP address, verification
            token and full HTML.
          </li>
        </ol>
      </LegalSection>

      <LegalSection heading="How long scanner data lasts">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong>Reports.</strong> The scanner can reuse a report for up to 24 hours. Separately
            saved project tasks follow the workspace rules below.
          </li>
          <li>
            <strong>Abuse prevention.</strong> To limit scans over a rolling hour, the scanner
            records a request time and a salted identifier derived from your IP address or network
            prefix. These records become eligible for deletion after one hour.
          </li>
          <li>
            <strong>Usage totals.</strong> The scanner keeps daily totals for website requests and
            AI reservations for 30 calendar days, including the current day, in UTC.
          </li>
        </ul>
        <p>
          When the scanner is active, its hourly cleanup targets expired reports, abandoned
          processing records, old request records and outdated totals in the scanner database. A
          locked record or interrupted job can delay deletion until a later run.
        </p>
      </LegalSection>

      <LegalSection heading="Provider records">
        <p>
          Hosting logs, backups and providers’ security records have separate retention periods.
          Expiring a report in Milo does not delete these records.
        </p>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong>Google.</strong> Google retains prompts, context and responses for 55 days for
            abuse monitoring and required legal disclosures. Authorised staff may review flagged
            content. See Google’s{" "}
            <a
              className="underline underline-offset-4"
              href="https://ai.google.dev/gemini-api/docs/usage-policies"
            >
              abuse monitoring policy
            </a>{" "}
            and{" "}
            <a
              className="underline underline-offset-4"
              href="https://ai.google.dev/gemini-api/terms"
            >
              paid Gemini API terms
            </a>
            .
          </li>
          <li>
            <strong>Cloudflare.</strong> Our scanner events include the result type, duration and a
            shortened, salted identifier. Cloudflare’s{" "}
            <a
              className="underline underline-offset-4"
              href="https://developers.cloudflare.com/observability/pricing/"
            >
              Workers Logs
            </a>{" "}
            retain events for seven days by default. Cloudflare keeps its own security records
            according to the purpose and its legal obligations, as described in its{" "}
            <a
              className="underline underline-offset-4"
              href="https://www.cloudflare.com/privacypolicy/"
            >
              privacy policy
            </a>
            .
          </li>
          <li>
            <strong>Supabase.</strong> The{" "}
            <a className="underline underline-offset-4" href="https://supabase.com/pricing">
              scanner database plan
            </a>{" "}
            includes one day of API and database logs. It does not include automatic backups.
          </li>
          <li>
            <strong>Lovable.</strong> Our app host keeps personal data as needed during the
            agreement, subject to deletion requests and exceptions for account closure, fraud
            prevention, legal claims and legal obligations. Deleted data may remain in backups for a
            limited time. See{" "}
            <a
              className="underline underline-offset-4"
              href="https://lovable.dev/data-processing-agreement"
            >
              Annex 1 of Lovable’s agreement
            </a>
            .
          </li>
        </ul>
      </LegalSection>

      <LegalSection heading="Your account, projects and billing">
        <p>
          We use your email and sign-in information to manage access. We store the business details,
          websites, language settings, plans, drafts and tasks you add to your workspace. If you
          connect a website, Milo stores its connection settings and sends the content you choose to
          publish. AI features may send prompts and relevant project information to a model
          provider.
        </p>
        <p>
          We use billing details, including your billing country and tax information where provided,
          to manage plans and invoices. Where checkout is available, Stripe processes payment
          information and returns billing and subscription information to Milo.
        </p>
        <p>
          We retain account and workspace data while needed to provide the service. When you request
          deletion, some records may need to be kept longer to meet accounting obligations or
          resolve a dispute.
        </p>
      </LegalSection>

      <LegalSection heading="Browser storage and analytics">
        <p>
          Milo uses browser storage for sign-in and, if you choose to continue from a scan, to carry
          a suggested action into project setup. Websites using Milo Analytics may send pseudonymous
          visitor and session identifiers, page and referral addresses, browser information and
          interactions. See the{" "}
          <Link to="/cookies" className="underline underline-offset-4">
            Cookie &amp; Analytics Policy
          </Link>
          .
        </p>
      </LegalSection>

      <LegalSection heading="Why we process personal data">
        <p>
          We process account and project data as needed to provide the services you request under
          our agreement with you. We keep accounting records to meet legal obligations.
        </p>
        <p>
          We rely on our legitimate interests in protecting the service, limiting automated abuse
          and managing capacity for bot checks, rate limits and security logs.
        </p>
        <p>
          When public business pages incidentally include professional details about people, we rely
          on our legitimate interests in helping businesses assess their pages and avoiding repeated
          website requests and AI analysis. This covers extracting text, generating the report and
          reusing it for the same page and language for up to 24 hours. We limit the text sent for
          analysis, restrict requests and keep the scanner database separate from workspaces.
        </p>
        <p>
          <strong>You can object to processing based on legitimate interests.</strong> Email{" "}
          {supportLink} to explain your situation or request removal of a report. You do not need a
          Milo account.
        </p>
      </LegalSection>

      <LegalSection heading="Providers and international transfers">
        <p>
          Our{" "}
          <Link to="/subprocessors" className="underline underline-offset-4">
            provider list
          </Link>{" "}
          describes the services that receive data and their transfer arrangements. The scanner
          database is in Stockholm. Providers may also process information outside the European
          Economic Area, including in the United States and Singapore. Depending on the recipient
          and destination, transfers rely on an applicable European Commission adequacy decision or
          safeguards such as the EU Standard Contractual Clauses. For details or a copy of the
          safeguards, contact {supportLink}.
        </p>
      </LegalSection>

      <LegalSection heading="Your rights and requests">
        <p>
          Depending on the circumstances, you can ask for access, correction, export, erasure or
          restriction of processing. Where processing relies on consent, you can withdraw it. Email{" "}
          {supportLink} to request a data export, deletion of a workspace or closure of your
          account. For a public scan, include the public page address and, if you know it, the
          approximate time. Please leave out private links, passwords and payment details.
        </p>
        <p>
          You can also raise a concern with your local data protection authority. In Sweden, see the{" "}
          <a className="underline underline-offset-4" href="https://www.imy.se/en/complaint">
            Swedish Authority for Privacy Protection (IMY)
          </a>
          .
        </p>
      </LegalSection>
    </LegalPage>
  );
}
