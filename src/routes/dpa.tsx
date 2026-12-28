import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { LEGAL_IDENTITY } from "@/lib/legal";

export const Route = createFileRoute("/dpa")({
  head: () => ({
    meta: [
      { title: "Data Processing Agreement Summary — Milo Growth" },
      {
        name: "description",
        content: "How Milo handles personal data on behalf of business customers.",
      },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/dpa" }],
  }),
  component: DpaPage,
});

function DpaPage() {
  return (
    <LegalPage
      title="Data Processing Agreement summary"
      lastUpdated="28 December 2026"
      intro="This page summarises the topics covered by a business data processing agreement (DPA). Reading it does not create or change an agreement. The terms agreed with your business govern the processing."
    >
      <LegalSection heading="When Milo acts as a processor">
        <p>
          When your business determines why and how to process personal data in a workspace, your
          business is the controller. {LEGAL_IDENTITY.legalName}, operator of Milo Growth, acts as a
          processor when handling that data on your documented instructions.
        </p>
        <p>
          {LEGAL_IDENTITY.operator} is the controller for the public website scanner, including
          report generation, temporary reuse and abuse prevention. The{" "}
          <Link to="/privacy" className="underline underline-offset-4">
            Privacy Policy
          </Link>{" "}
          explains these activities and how to object.
        </p>
      </LegalSection>

      <LegalSection heading="Workspace processing and duration">
        <p>
          Depending on the features you use, Milo hosts project data, generates content, sends
          approved content to connected websites and reports on website visits. Processing continues
          while we provide these services and until we return or delete the data under the
          applicable agreement.
        </p>
      </LegalSection>

      <LegalSection heading="Categories of data">
        <ul className="list-disc pl-5 space-y-1">
          <li>Account data (email, authentication identifiers)</li>
          <li>Project / workspace and business profile data</li>
          <li>Content and website data created in Milo</li>
          <li>Pseudonymous visitor and session identifiers, page addresses and analytics events</li>
        </ul>
      </LegalSection>

      <LegalSection heading="Categories of data subjects">
        <ul className="list-disc pl-5 space-y-1">
          <li>People your business authorises to use Milo</li>
          <li>People identified in the content or business information you provide</li>
          <li>Visitors to websites where your business uses Milo Analytics</li>
        </ul>
      </LegalSection>

      <LegalSection heading="Processor obligations">
        <p>
          Under{" "}
          <a
            className="underline underline-offset-4"
            href="https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng"
          >
            Article 28 of the GDPR
          </a>
          , processor terms must cover documented instructions, confidentiality, appropriate
          security measures, assistance with individual rights and security obligations, and access
          to compliance information and audits.
        </p>
      </LegalSection>

      <LegalSection heading="Controller obligations">
        <p>
          Your business is responsible for establishing a legal basis, providing required notices,
          giving lawful instructions and obtaining permission to connect and publish to each website
          it configures.
        </p>
      </LegalSection>

      <LegalSection heading="Subprocessors">
        <p>
          Our{" "}
          <Link to="/subprocessors" className="underline underline-offset-4">
            provider list
          </Link>{" "}
          explains which services handle data. The applicable agreement governs authorisation of
          subprocessors, notice of changes and the opportunity to object. Subprocessors must be
          bound by equivalent data protection obligations.
        </p>
      </LegalSection>

      <LegalSection heading="Security measures">
        <p>
          Security measures are summarised on the{" "}
          <Link to="/security" className="underline underline-offset-4">
            Security
          </Link>{" "}
          page, including authentication, row-level access control, server-side handling of secrets
          and privacy-conscious analytics.
        </p>
      </LegalSection>

      <LegalSection heading="Assistance with data subject rights">
        <p>
          Your business handles requests about personal data it controls. As processor, we assist
          with responses using appropriate technical and organisational measures.
        </p>
      </LegalSection>

      <LegalSection heading="Breach notification">
        <p>
          When acting as a processor, we must notify your business without undue delay after
          becoming aware of a personal data breach affecting the data we process on your behalf.
        </p>
      </LegalSection>

      <LegalSection heading="Deletion or return of data">
        <p>
          At the end of the service, your business chooses whether we return or delete personal data
          we process on its behalf. We must delete remaining copies unless the law requires us to
          keep them. See the{" "}
          <Link to="/privacy" className="underline underline-offset-4">
            Privacy Policy
          </Link>{" "}
          for how to make a request.
        </p>
      </LegalSection>

      <LegalSection heading="International transfers">
        <p>
          A transfer outside the European Economic Area may rely on an applicable adequacy decision
          or safeguards such as the EU Standard Contractual Clauses. Our{" "}
          <Link to="/subprocessors" className="underline underline-offset-4">
            provider list
          </Link>{" "}
          describes the arrangements for hosting and the public scanner. Contact us for the transfer
          terms and safeguards applicable to your workspace.
        </p>
      </LegalSection>

      <LegalSection heading="Contact">
        <p>
          To request a DPA for your business or ask which terms apply, email{" "}
          <a
            className="underline underline-offset-4"
            href={`mailto:${LEGAL_IDENTITY.supportEmail}`}
          >
            {LEGAL_IDENTITY.supportEmail}
          </a>
          .
        </p>
      </LegalSection>
    </LegalPage>
  );
}
