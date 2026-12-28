import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { LEGAL_IDENTITY } from "@/lib/legal";

export const Route = createFileRoute("/security")({
  head: () => ({
    meta: [
      { title: "Security — Milo Growth" },
      {
        name: "description",
        content: "How Milo Growth protects accounts, data and publishing secrets.",
      },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/security" }],
  }),
  component: SecurityPage,
});

function SecurityPage() {
  return (
    <LegalPage
      title="Security"
      lastUpdated="28 December 2026"
      intro="How Milo protects workspace data, handles public scan requests and responds to security reports."
    >
      <LegalSection heading="Security overview">
        <p>
          Milo is built on managed infrastructure with authentication, access control and
          server-side handling of sensitive values. Security is an ongoing process and this page
          reflects our current practices during the beta.
        </p>
      </LegalSection>

      <LegalSection heading="Authentication">
        <p>
          Access to a workspace requires sign-in through our managed authentication provider.
          Visitors can use the public website checks without signing in.
        </p>
      </LegalSection>

      <LegalSection heading="Workspace and project access">
        <p>
          Workspace and project permissions determine which projects a signed-in user can access.
        </p>
      </LegalSection>

      <LegalSection heading="Access control (row-level security)">
        <p>
          Server-side row-level security policies restrict which workspace records a signed-in user
          can read or change.
        </p>
      </LegalSection>

      <LegalSection heading="Public website scans">
        <p>
          The scanner checks requests with Cloudflare Turnstile, limits attempts and keeps reports
          in a separate database. Visitors cannot query that database directly. Anyone who passes
          the checks and requests the same public page in the same language may receive the same
          report for up to 24 hours. Only submit public business pages you have permission to scan.
          Keep private and sensitive information out of scans.
        </p>
      </LegalSection>

      <LegalSection heading="Server-side secrets">
        <p>
          Service credentials and integration secrets are used only on the server. They are not
          exposed to the browser or embedded in client code.
        </p>
      </LegalSection>

      <LegalSection heading="Publishing secrets">
        <p>
          When you connect a website, the publish secret is stored privately and sent only as a
          request header to your configured endpoint. The same secret must be configured on your
          target website. It is not shown publicly or shared with other users.
        </p>
      </LegalSection>

      <LegalSection heading="Analytics privacy">
        <p>
          Milo Analytics uses pseudonymous visitor and session identifiers. Page addresses and
          referrers can contain personal details. See the{" "}
          <Link to="/cookies" className="underline underline-offset-4">
            Cookie &amp; Analytics Policy
          </Link>
          .
        </p>
      </LegalSection>

      <LegalSection heading="Scanner backups and recovery">
        <p>
          The scanner’s{" "}
          <a className="underline underline-offset-4" href="https://supabase.com/pricing">
            Supabase plan
          </a>{" "}
          does not include automatic database backups. We can rebuild the empty database structure
          from versioned scripts. Those scripts cannot recover scan reports, request records or
          usage totals. Save a copy of any findings you need to keep.
        </p>
      </LegalSection>

      <LegalSection heading="Monitoring and error handling">
        <p>
          The scanner records the outcome and duration of each request with a shortened client
          identifier when available. Its event messages exclude raw IP addresses, page content and
          verification tokens. We can check cleanup runs and overdue records in the database. See
          the{" "}
          <Link to="/privacy" className="underline underline-offset-4">
            Privacy Policy
          </Link>{" "}
          for retention periods.
        </p>
      </LegalSection>

      <LegalSection heading="Vulnerability / security contact">
        <p>
          To report a security concern, contact{" "}
          <a
            className="underline underline-offset-4"
            href={`mailto:${LEGAL_IDENTITY.securityEmail}`}
          >
            {LEGAL_IDENTITY.securityEmail}
          </a>
          .
        </p>
      </LegalSection>

      <LegalSection heading="Incident response">
        <p>
          We assess reports to identify affected systems and data, limit the impact and address the
          cause. If a personal data breach occurs, we notify affected customers, individuals and
          authorities as required by our role and applicable law.
        </p>
      </LegalSection>

      <LegalSection heading="Responsible disclosure">
        <p>
          Send the affected page, time and a brief description to our security contact. Leave out
          credentials, personal data and private content. Please give us a reasonable opportunity to
          address the issue before public disclosure.
        </p>
      </LegalSection>

      <LegalSection heading="Enterprise certifications">
        <p>
          Milo is not currently ISO 27001 or SOC 2 certified. These may be considered later as the
          product matures. We do not claim certifications or penetration tests that we do not hold.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
