import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Link2, Check, Lightbulb } from "lucide-react";
import { auditHandoffText } from "@/i18n/public-audit-handoff";
import { setupGuideCopy } from "@/i18n/setup-guide";
import { guideSteps, guideFragment, publicGuideLink } from "@/lib/setup-guide";
import type { OnboardingLanguage } from "@/lib/types";
import "../setup-guide.css";

function CopyStep({
  step,
  language,
  ready,
}: {
  step: number;
  language: OnboardingLanguage;
  ready: boolean;
}) {
  const copy = setupGuideCopy[language];
  const [result, setResult] = useState<"idle" | "copied" | "manual">("idle");
  const url = publicGuideLink(step);
  const pending = useRef(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (result === "manual") {
      field.current?.focus();
      field.current?.select();
    }
  }, [result]);

  async function capture() {
    if (!ready || pending.current) return;
    pending.current = true;
    try {
      await navigator.clipboard.writeText(url);
      if (alive.current) setResult("copied");
    } catch {
      if (alive.current) setResult("manual");
    } finally {
      pending.current = false;
    }
  }
  return (
    <div className="mg-share">
      <button type="button" disabled={!ready} data-guide-copy="" onClick={capture}>
        {result === "copied" ? (
          <Check aria-hidden="true" size={18} />
        ) : (
          <Link2 aria-hidden="true" size={18} />
        )}
        <span aria-live="polite">{result === "copied" ? copy.copied : copy.copy}</span>
      </button>
      {result === "manual" && (
        <label>
          {copy.manual}
          <input
            ref={field}
            data-guide-url=""
            value={url}
            type="text"
            readOnly
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
      )}
    </div>
  );
}

export function SetupGuide({
  language,
  current,
  ready,
}: {
  language: OnboardingLanguage;
  current: number;
  ready: boolean;
}) {
  const copy = setupGuideCopy[language];
  const heading = useRef<HTMLHeadingElement>(null);
  const requestFocus = useRef(false);
  const key = guideSteps[current - 1];
  const step = copy.steps[key];
  const auditHint =
    key === "website"
      ? copy.fixedSite
      : key === "profile" || key === "review"
        ? copy.fromAudit.replace("{action}", auditHandoffText(language, "auditHandoff.finishSetup"))
        : null;
  function visit(target: number) {
    if (!ready) return;
    if (target === current) {
      heading.current?.focus();
      return;
    }
    requestFocus.current = true;
    window.location.hash = guideFragment(target);
  }
  useEffect(() => {
    if (requestFocus.current) {
      requestFocus.current = false;
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: "nearest" });
    }
  }, [current]);

  return (
    <section className="milo-guide" aria-busy={!ready} aria-labelledby="guide-title">
      <header>
        <div>
          <h1 id="guide-title">{copy.title}</h1>
          <p>{copy.intro}</p>
        </div>
        <CopyStep ready={ready} step={current} language={language} key={current} />
      </header>
      <div className="mg-reader">
        <nav aria-label={copy.nav}>
          {guideSteps.map((key, i) => (
            <button
              key={key}
              type="button"
              disabled={!ready}
              data-guide-step={key}
              aria-current={current === i + 1 ? "step" : undefined}
              aria-controls="guide-content"
              onClick={() => visit(i + 1)}
            >
              <span aria-hidden="true">{i + 1}</span>
              <span>{copy.steps[key].label}</span>
            </button>
          ))}
        </nav>
        <div id="guide-content">
          <p className="mg-count">
            {copy.step} {current} / {guideSteps.length} · {step.label}
          </p>
          <h2 data-guide-heading="" tabIndex={-1} ref={heading}>
            {step.title}
          </h2>
          <p>{step.body}</p>
          <div className="mg-example">
            <strong>{copy.example}</strong>
            <p>{step.example}</p>
          </div>
          <p className="mg-tip">
            <Lightbulb size={18} aria-hidden="true" />
            {step.tip}
          </p>
          {auditHint && <p className="mg-audit">{auditHint}</p>}
          <div className="mg-controls">
            {current > 1 && (
              <button
                type="button"
                disabled={!ready}
                data-guide-prev=""
                onClick={() => visit(current - 1)}
              >
                <ArrowLeft size={18} aria-hidden="true" />
                {copy.previous}
              </button>
            )}
            {current < guideSteps.length ? (
              <button
                type="button"
                disabled={!ready}
                className="mg-primary"
                data-guide-next=""
                onClick={() => visit(current + 1)}
              >
                {copy.next}
                <ArrowRight size={18} aria-hidden="true" />
              </button>
            ) : (
              <Link to="/app/today" className="mg-primary" data-guide-today="">
                {copy.today}
                <ArrowRight size={18} aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
