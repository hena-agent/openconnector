import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { isLocale, words } from "../../lib/locale";
import { DialogProvider } from "../../components/dialogs";
import "@fontsource-variable/ibm-plex-sans";
import "@fontsource-variable/noto-sans-kr";
import "../styles.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "OpenConnector", robots: { index: false, follow: false } };

export default async function Layout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const header = await headers();
  const path = header.get("x-console-path") ?? `/${locale}`;
  return <html lang={locale}><body>
    <a className="skip" href="#main">{words(locale)("본문으로 이동", "Skip to content")}</a>
    <DialogProvider locale={locale}><div className="console-root" data-path={path}>{children}</div></DialogProvider>
  </body></html>;
}
