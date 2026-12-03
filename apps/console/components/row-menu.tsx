"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Ellipsis } from "lucide-react";
import { createContext, useContext, useRef, useTransition, type ComponentProps, type ReactNode } from "react";

const AfterClose = createContext<(callback: () => void) => void>(() => {});

// shadcn/ui Dropdown Menu, styled with the console's existing popover tokens.
export function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const afterClose = useRef<() => void>(undefined);
  return <Menu.Root modal={false}>
    <Menu.Trigger ref={trigger} className="icon-button" aria-label={label} title={label}><Ellipsis size={18} /></Menu.Trigger>
    <Menu.Portal>
      <Menu.Content className="picker-popover row-menu" align="end" sideOffset={4} collisionPadding={8}
        onCloseAutoFocus={event => {
          if (!afterClose.current) return;
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
          const callback = afterClose.current;
          afterClose.current = undefined;
          callback();
        }}>
        <AfterClose.Provider value={callback => { afterClose.current = callback; }}>{children}</AfterClose.Provider>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

export function RowMenuItem({ afterClose, ...props }: ComponentProps<typeof Menu.Item> & { afterClose?: () => void }) {
  const defer = useContext(AfterClose);
  return <Menu.Item className="picker-item" onSelect={afterClose ? () => defer(afterClose) : undefined} {...props} />;
}

export function RowAction({ action, fields, children, destructive }: {
  action: (data: FormData) => Promise<void>; fields: Record<string, string>; children: ReactNode; destructive?: boolean;
}) {
  const [pending, startTransition] = useTransition();
  return <RowMenuItem disabled={pending} data-variant={destructive ? "destructive" : undefined} onSelect={() => {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.set(name, value);
    startTransition(() => action(data));
  }}>{children}</RowMenuItem>;
}
