/**
 * The demo's own words (`i18n/resources/<language>/demo.json`). Only the demo reads them, so the
 * production Web's catalogs (`i18n/catalogs.ts`) leave them out and its build carries none of them.
 */
import { language } from "@/i18n/text";
import { type Catalog, createText } from "@stoa/agent-core/i18n/text";
import demoEn from "../i18n/resources/en/demo.json";
import demoKo from "../i18n/resources/ko/demo.json";

export const demoCatalogs: Record<"en" | "ko", Catalog> = {
  en: { demo: demoEn },
  ko: { demo: demoKo },
};

export const { text } = createText([
  { locale: language, catalog: demoCatalogs[language] },
  { locale: "en", catalog: demoCatalogs.en },
]);
