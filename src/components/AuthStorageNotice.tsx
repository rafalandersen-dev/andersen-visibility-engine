import { Link } from "@tanstack/react-router";
import { authStorageNoticeCopy } from "@/i18n/auth-screen";
import type { useAuthLanguage } from "@/hooks/use-auth-language";
import { AuthLanguagePicker } from "./AuthLanguagePicker";
import { Button } from "./ui/button";

export function AuthStorageNotice({
  headingKey,
  language,
  chooseLanguage,
  t,
}: ReturnType<typeof useAuthLanguage> & { headingKey: string }) {
  const copy = authStorageNoticeCopy[language];
  return (
    <div lang={language} className="milo-public milo-access">
      <header className="access-top">
        <Link to="/" className="access-brand" title={t("authScreen.home")}>
          <strong>milo</strong> Growth
        </Link>
        <AuthLanguagePicker language={language} onChange={chooseLanguage} />
      </header>
      <main className="access-form access-reset">
        <h1>{t(headingKey)}</h1>
        <p role="alert" className="mt-3 text-sm text-muted-foreground">
          {copy.message}
        </p>
        <Button className="mt-5 w-full" onClick={() => window.location.reload()}>
          {copy.reload}
        </Button>
      </main>
    </div>
  );
}
