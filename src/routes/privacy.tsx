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
          {LEGAL_IDENTITY.legalName}, based in {LEGAL_IDENTITY.address}, operates Milo Growth.
          Contact {supportLink} about your account, a public scan or a privacy request.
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
          When the URL scanner is available, submit only a public page you have permission to scan.
          Avoid links containing private information, sign-in tokens or sensitive material. Other
          people who request the same page in the same language may receive the cached report.
        </p>
        <ol className="list-decimal space-y-2 pl-5">
          <li>
            Cloudflare Turnstile checks browser and connection signals when the scanner loads. On
            submission, Milo’s Cloudflare Worker receives the URL, language, IP address and
            verification token. It sends the token and IP address to Cloudflare for validation.
          </li>
          <li>
            Milo removes the query string and fragment from the submitted address before fetching
            the page. The site receives a request from the scanner. Page text, headings and
            descriptions may contain personal information such as names or contact details.
          </li>
          <li>
            For a new report, Milo may send extracted text, page details and the requested language
            directly to Google’s paid Gemini API. If the reply is unavailable or incomplete, Milo
            can estimate readiness from the page itself.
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
            prefix.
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
        <p>
          Scanner logs record the event, result type, duration and a shortened identifier. Hosting
          logs, backups and providers’ own security records have separate retention periods. Google
          may temporarily log prompts and responses for safety and legal purposes under its{" "}
          <a className="underline underline-offset-4" href="https://ai.google.dev/gemini-api/terms">
            Gemini API terms
          </a>
          .
        </p>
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
          We process data to provide the services you request under our agreement with you and to
          meet applicable legal obligations, such as keeping accounting records. We rely on our
          legitimate interests in securing the service, limiting automated abuse and managing
          capacity. You can object to processing based on legitimate interests.
        </p>
      </LegalSection>

      <LegalSection heading="Providers and international transfers">
        <p>
          Our{" "}
          <Link to="/subprocessors" className="underline underline-offset-4">
            provider list
          </Link>{" "}
          describes which services receive data. They may process information outside the European
          Economic Area. For details of the countries, applicable transfer arrangements or a copy of
          relevant safeguards for your service, contact {supportLink}.
        </p>
      </LegalSection>

      <LegalSection heading="Your rights and requests">
        <p>
          Depending on the circumstances, you can ask for access, correction, export, erasure or
          restriction of processing. Where processing relies on consent, you can withdraw it. Email{" "}
          {supportLink} to request a data export, deletion of a workspace or closure of your
          account. For a public scan, include the public page address and approximate time. Please
          leave out private links, passwords and payment details.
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
