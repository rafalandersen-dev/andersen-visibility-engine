import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage, LegalSection } from "@/components/LegalPage";

export const Route = createFileRoute("/cookies")({
  head: () => ({
    meta: [
      { title: "Cookie & Analytics Policy — Milo Growth" },
      { name: "description", content: "How Milo uses storage and privacy-conscious analytics." },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/cookies" }],
  }),
  component: CookiesPage,
});

const CLIENT_SNIPPET =
  "We use Milo Analytics to understand page visits and interactions. It can store visitor and session identifiers in your browser and record page addresses, referrers, browser details and interactions.";

function CookiesPage() {
  return (
    <LegalPage
      title="Cookie & Analytics Policy"
      lastUpdated="28 December 2026"
      intro="This page explains what Milo stores in your browser, how the optional scanner checks requests and how Milo Analytics works on websites that use it."
    >
      <LegalSection heading="App authentication and session storage">
        <p>
          The Milo app may use authentication and session storage to keep you signed in while you
          use the product.
        </p>
      </LegalSection>

      <LegalSection heading="Website checks">
        <p>
          Pasted homepage text is checked locally. When the website scanner is enabled, Cloudflare
          Turnstile checks browser and connection signals, including your IP address, as the scanner
          loads. Read the{" "}
          <a
            className="underline underline-offset-4"
            href="https://www.cloudflare.com/turnstile-privacy-policy/"
          >
            Turnstile privacy notice
          </a>
          .
        </p>
        <p>
          If you continue from a scan into project setup, Milo may store one suggested action, its
          public page address and a timestamp in local storage. A random reference links it to setup
          in the same browser. The public page address may appear in the setup link. The reference
          expires after two hours. An expired entry may remain on the device until Milo checks it,
          you start setup from another scan or you clear site data. A task you save in a workspace
          is stored separately.
        </p>
      </LegalSection>

      <LegalSection heading="Milo Analytics on customer websites">
        <p>
          Websites using Milo Analytics can record page views, clicks and other configured events,
          including page addresses, titles, referrers, browser information and event details. The
          event record excludes your full IP address. Site operators should keep personal details
          out of URLs and event data.
        </p>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            <code>milo_consent</code> stores a consent choice in local storage.
          </li>
          <li>
            <code>milo_vid</code> stores a pseudonymous visitor identifier in local storage.
          </li>
          <li>
            <code>milo_sid</code> stores a session identifier in session storage for the tab.
          </li>
        </ul>
        <p>
          The website controls how permission is requested. While consent is pending, the script can
          hold up to 50 events in memory. Granting permission sends queued events. Denying
          permission discards the queue and removes the visitor and session identifiers. Local
          storage can persist across visits until it is removed or you clear site data.
        </p>
      </LegalSection>

      <LegalSection heading="About AI-related signals">
        <p>
          AI-related signals are inferred from referrer and user-agent information. They do not mean
          your business ranks or is cited in AI tools — they simply indicate traffic or crawler
          activity that appears AI-related.
        </p>
      </LegalSection>

      <LegalSection heading="Disclosure on client websites">
        <p>
          Client websites using Milo Analytics may need to disclose it in their own privacy or
          cookie notice, depending on their jurisdiction and setup. Adapt the example below to your
          own configuration.
        </p>
        <div className="rounded-md border border-border bg-secondary/40 p-3 text-xs text-foreground/85">
          {CLIENT_SNIPPET}
        </div>
      </LegalSection>

      <LegalSection heading="More information">
        <p>
          For how analytics data fits into our wider data practices, see the
          <Link to="/privacy" className="underline underline-offset-4">
            {" "}
            Privacy Policy
          </Link>
          .
        </p>
      </LegalSection>
    </LegalPage>
  );
}
