"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Select from "@radix-ui/react-select";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useId } from "react";
import { words, type Locale } from "../lib/locale";

const paths = {
  folder: "M2.5 5h4l1.5 1.5h5.5v6.75h-11z",
  workspace: "M3 3h10v10H3zM3 7h10M7 7v6",
  chevron: "m4 6 4 4 4-4",
  check: "m3.5 8 3 3 6-6",
  plus: "M8 3.5v9M3.5 8h9",
  list: "M5 4h8M5 8h8m-8 4h8M2.5 4h.25M2.5 8h.25m-.25 4h.25",
  globe: "M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0ZM2 8h12M8 2a10 10 0 0 1 0 12A10 10 0 0 1 8 2Z",
};

function Glyph({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

const languageNames = { ko: "한국어", en: "English" } satisfies Record<Locale, string>;

export function LanguagePicker({ locale }: { locale: Locale }) {
  const t = words(locale);
  const path = usePathname();
  const query = useSearchParams().toString();
  const suffix = `${path.slice(locale.length + 1)}${query ? `?${query}` : ""}`;
  const label = t("언어", "Language");
  return <Menu.Root modal={false}>
    <Menu.Trigger className="picker-trigger language-trigger" aria-label={`${label} · ${languageNames[locale]}`}>
      <Glyph name="globe" />
      <span lang={locale}>{languageNames[locale]}</span>
      <span className="picker-chevron"><Glyph name="chevron" /></span>
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content className="picker-popover language-menu" align="end" sideOffset={6} collisionPadding={12}>
        <Menu.Label className="picker-label">{label}</Menu.Label>
        {Object.entries(languageNames).map(([code, name]) => <Menu.Item key={code} asChild className="picker-item">
          <Link href={`/${code}${suffix}`} hrefLang={code} aria-current={locale === code ? "true" : undefined}>
            <span lang={code}>{name}</span>
            {locale === code && <span className="picker-check"><Glyph name="check" /></span>}
          </Link>
        </Menu.Item>)}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

export function ProviderPicker({ locale, current, options }: {
  locale: Locale; current: string; options: { id: string; label: string; href: string }[];
}) {
  const t = words(locale);
  const label = t("공급자", "Provider");
  const currentLabel = options.find((option) => option.id === current)?.label;
  return <div className="provider-picker">
    <span className="picker-caption">{label}</span>
    <Menu.Root modal={false}>
      <Menu.Trigger className="picker-trigger" aria-label={`${label} · ${currentLabel}`}>
        <span className="picker-name">{currentLabel}</span>
        <span className="picker-chevron"><Glyph name="chevron" /></span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="picker-popover project-menu" align="start" sideOffset={6} collisionPadding={12}>
          <Menu.Label className="picker-label">{t("이 기능에 연결할 수 있는 공급자", "Providers for this capability")}</Menu.Label>
          {options.map((option) => <Menu.Item key={option.id} className="picker-item" asChild>
            <Link href={option.href} aria-current={current === option.id ? "true" : undefined}>
              {option.label}{current === option.id && <span className="picker-check"><Glyph name="check" /></span>}
            </Link>
          </Menu.Item>)}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  </div>;
}

export function ProjectSwitcher({ locale, options, selected, allHref }: {
  locale: Locale;
  options: { id: string; label: string; href: string }[];
  selected?: string;
  allHref: string;
}) {
  const t = words(locale);
  const current = options.find((option) => option.id === selected);
  return <Menu.Root modal={false}>
    <Menu.Trigger className="picker-trigger project-switch" title={current?.label}>
      <span className="picker-badge"><Glyph name="folder" /></span>
      <span className="picker-copy">
        <span className="picker-caption">{t("현재 프로젝트", "Current project")}</span>
        <span className="picker-name">{current?.label ?? t("프로젝트 선택", "Select a project")}</span>
      </span>
      <span className="picker-chevron"><Glyph name="chevron" /></span>
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content className="picker-popover project-menu" align="start" sideOffset={6} collisionPadding={12}>
        <Menu.Label className="picker-label">{t("프로젝트", "Projects")}</Menu.Label>
        {options.length ? options.map(({ id, label, href }) =>
          <Menu.Item className="picker-item" key={id} asChild>
            <Link href={href} title={label} aria-current={id === selected ? "true" : undefined}>
              <Glyph name="folder" /><span className="picker-name">{label}</span>
              {id === selected && <span className="picker-check"><Glyph name="check" /></span>}
            </Link>
          </Menu.Item>
        ) : <p className="picker-empty">{t("아직 등록된 프로젝트가 없습니다.", "No projects yet.")}</p>}
        <Menu.Separator className="picker-separator" />
        <Menu.Item className="picker-item" asChild>
          <Link href={allHref}><Glyph name="list" />{t("모든 프로젝트", "All projects")}</Link>
        </Menu.Item>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

export function WorkspacePicker({ locale, workspaces, workspace }: { locale: Locale; workspaces: string[]; workspace?: string }) {
  const t = words(locale);
  return <PickerSelect key={workspace ?? workspaces[0]} label={t("워크스페이스", "Workspace")} name="workspace" value={workspace ?? workspaces[0] ?? "new"} badge="workspace">
    {workspaces.map((workspace) => <PickerOption key={workspace} value={workspace} label={workspace.slice(0, 8)} icon="workspace" />)}
    {workspaces.length > 0 && <Select.Separator className="picker-separator" />}
    <PickerOption value="new" label={t("새 워크스페이스", "New workspace")} icon="plus" />
  </PickerSelect>;
}

export function FilterPicker({ label, name, value, options, placeholder }: {
  label: string; name: string; value?: string; options: { value: string; label: string }[]; placeholder?: string;
}) {
  return <PickerSelect label={label} name={name} value={value} placeholder={placeholder}>
    {options.map((option) => <PickerOption key={option.value} {...option} />)}
  </PickerSelect>;
}

function PickerSelect({ label, name, value, badge, children, placeholder }: {
  label: string; name: string; value?: string; badge?: keyof typeof paths; children: React.ReactNode; placeholder?: string;
}) {
  const id = useId();
  return <div className="workspace-picker">
    <label htmlFor={id}>{label}</label>
    <Select.Root name={name} defaultValue={value} required>
      <Select.Trigger id={id} className="picker-trigger">
        {badge && <span className="picker-badge"><Glyph name={badge} /></span>}
        <span className="picker-name"><Select.Value placeholder={placeholder} /></span>
        <Select.Icon className="picker-chevron"><Glyph name="chevron" /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="picker-popover workspace-menu" position="popper" align="start" sideOffset={6} collisionPadding={12}>
          <Select.ScrollUpButton className="picker-scroll picker-scroll-up"><Glyph name="chevron" /></Select.ScrollUpButton>
          <Select.Viewport>{children}</Select.Viewport>
          <Select.ScrollDownButton className="picker-scroll"><Glyph name="chevron" /></Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  </div>;
}

function PickerOption({ value, label, icon }: { value: string; label: string; icon?: keyof typeof paths }) {
  return <Select.Item value={value} className="picker-item">
    {icon && <Glyph name={icon} />}
    <Select.ItemText>{label}</Select.ItemText>
    <Select.ItemIndicator className="picker-check"><Glyph name="check" /></Select.ItemIndicator>
  </Select.Item>;
}
