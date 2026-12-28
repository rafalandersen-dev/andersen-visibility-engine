import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { LEGAL_IDENTITY } from "@/lib/legal";

export const Route = createFileRoute("/subprocessors")({
  head: () => ({
    meta: [
      { title: "Subprocessors — Milo Growth" },
      {
        name: "description",
        content: "Who processes business, website and billing data for Milo Growth, and why.",
      },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/subprocessors" }],
  }),
  component: SubprocessorsPage,
});

type Row = {
  provider: string;
  purpose: string;
  data: string;
};

const ROWS: Row[] = [
  {
    provider: "Lovable",
    purpose: "App hosting, deployment and transactional email",
    data: "Web requests, application data, email addresses and messages for sign-in and notifications.",
  },
  {
    provider: "Supabase",
    purpose: "Authentication, database and storage",
    data: "Account details, projects and content. A separate scanner database in Stockholm, Sweden, holds reports, request times, salted identifiers and daily totals.",
  },
  {
    provider: "Cloudflare",
    purpose: "Domain services, request handling and abuse prevention",
    data: "Domain queries and web requests. Turnstile checks IP addresses, browser and connection signals and the site origin. The scanner Worker handles the URL, language, verification token, IP address, page content and report.",
  },
  {
    provider: "Google Gemini API",
    purpose: "Generate a new public website report when the scanner is enabled",
    data: "Requested language, a public text excerpt, headings, title, description, page signals and generated report. These may include names, roles or business contact details.",
  },
  {
    provider: "OpenAI",
    purpose: "Text generation, analysis and images in the workspace",
    data: "Prompts, selected business or website information and other inputs for the requested feature.",
  },
  {
    provider: "OpenRouter",
    purpose: "Alternative workspace model routing, when configured",
    data: "Prompts and relevant project information for the selected model.",
  },
  {
    provider: "Stripe",
    purpose: "Checkout, subscriptions and billing where available",
    data: "Billing and tax details, payment information entered with Stripe, subscription records and payment status.",
  },
  {
    provider: "Resend",
    purpose: "Outreach email where enabled",
    data: "Sender and recipient addresses, email content and delivery information.",
  },
];

function SubprocessorsPage() {
  return (
    <LegalPage
      title="Subprocessors"
      lastUpdated="28 December 2026"
      intro="The providers that handle your data depend on the features you use. Checking pasted homepage text happens in your browser. Scanning a public website uses additional services."
    >
      <div className="rounded-lg border border-border bg-card overflow-x-auto">
        <table className="w-full text-sm min-w-[560px]">
          <caption className="sr-only">Milo providers, purposes and data processed</caption>
          <thead className="bg-secondary/60 text-xs uppercase tracking-[0.14em] text-muted-foreground">
            <tr>
              <th scope="col" className="text-left px-4 py-3 font-medium">
                Provider
              </th>
              <th scope="col" className="text-left px-4 py-3 font-medium">
                Purpose
              </th>
              <th scope="col" className="text-left px-4 py-3 font-medium">
                Data processed
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border align-top">
            {ROWS.map((r) => (
              <tr key={r.provider} className="hover:bg-secondary/40">
                <th scope="row" className="text-left px-4 py-3 font-medium">
                  {r.provider}
                </th>
                <td className="px-4 py-3 text-foreground/85">{r.purpose}</td>
                <td className="px-4 py-3 text-muted-foreground">{r.data}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <LegalSection heading="Who handles the scanner and its web pages">
        <p>
          The companies below may process data outside the European Economic Area (EEA). Their
          contracting addresses and the locations where they process data can differ. Where a
          European Commission adequacy decision covers a transfer, it can be used for that transfer.
          The EU Standard Contractual Clauses (SCCs) provide safeguards for transfers that need
          them.
        </p>
        <ul className="list-disc space-y-3 pl-5">
          <li>
            <strong>Lovable Labs Incorporated (United States)</strong> hosts the web app. Its{" "}
            <a
              className="underline underline-offset-4"
              href="https://lovable.dev/data-processing-agreement"
            >
              data processing agreement
            </a>{" "}
            covers users of published apps and incorporates SCCs for transfers outside the EEA
            without an adequacy decision.
          </li>
          <li>
            <strong>Supabase Pte. Ltd. (Singapore)</strong> hosts the scanner database in Stockholm.
            Section 12 of its{" "}
            <a
              className="underline underline-offset-4"
              href="https://supabase.com/legal/customer-resources/data-processing-addendum"
            >
              data processing addendum
            </a>{" "}
            incorporates SCCs for applicable international transfers.
          </li>
          <li>
            <strong>Cloudflare, Inc. (United States)</strong> processes requests on our behalf. Its{" "}
            <a
              className="underline underline-offset-4"
              href="https://www.cloudflare.com/cloudflare-customer-dpa/"
            >
              data processing addendum
            </a>{" "}
            covers eligible transfers under the EU–US Data Privacy Framework and provides SCCs for
            restricted transfers. Cloudflare also acts as a separate controller when it uses signals
            to improve bot detection. See the{" "}
            <a
              className="underline underline-offset-4"
              href="https://www.cloudflare.com/turnstile-privacy-policy/"
            >
              Turnstile privacy notice
            </a>
            .
          </li>
          <li>
            <strong>Google Cloud EMEA Limited (Ireland)</strong> provides the paid Gemini API.
            Google and its providers may process prompts and responses in countries where they have
            facilities. Google’s{" "}
            <a
              className="underline underline-offset-4"
              href="https://business.safety.google/processorterms/"
            >
              data processing addendum
            </a>{" "}
            provides for a recognised transfer mechanism or, where unavailable, applicable SCCs.
          </li>
        </ul>
        <p>
          For details about a provider, its processing locations or a copy of the applicable
          safeguards, contact{" "}
          <a
            className="underline underline-offset-4"
            href={`mailto:${LEGAL_IDENTITY.supportEmail}`}
          >
            {LEGAL_IDENTITY.supportEmail}
          </a>
          .
        </p>
      </LegalSection>
      <p>
        See the{" "}
        <Link to="/privacy" className="underline underline-offset-4">
          Privacy Policy
        </Link>{" "}
        for scanner retention and your rights, and the{" "}
        <Link to="/cookies" className="underline underline-offset-4">
          Cookie &amp; Analytics Policy
        </Link>{" "}
        for Milo’s own analytics and browser storage.
      </p>
    </LegalPage>
  );
}
