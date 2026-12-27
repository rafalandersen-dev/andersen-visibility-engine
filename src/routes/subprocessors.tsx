import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage } from "@/components/LegalPage";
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
    data: "Account details, projects and content. When scanning is enabled, a separate database holds reports, request times, salted identifiers and daily totals.",
  },
  {
    provider: "Cloudflare",
    purpose: "Domain services, request handling and abuse prevention",
    data: "Domain queries. When the scanner is enabled, Workers and Turnstile process browser and network signals, including IP addresses. The Worker also handles the submitted URL, page content and report.",
  },
  {
    provider: "Google Gemini API",
    purpose: "Generate a new public website report when the scanner is enabled",
    data: "Requested language, page text, headings, descriptions and page signals. Public text may include contact details.",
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
      <p>
        Some providers may process information outside the European Economic Area. For details of
        the entities, regions and transfer arrangements applicable to your account, contact{" "}
        <a className="underline underline-offset-4" href={`mailto:${LEGAL_IDENTITY.supportEmail}`}>
          {LEGAL_IDENTITY.supportEmail}
        </a>
        .
      </p>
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
