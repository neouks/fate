"use client";

import * as React from "react";

import { useRouter } from "next/navigation";
import { Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { openSystemSettings } from "@/lib/system-settings";
import { sidebarItems, systemSettingsItems } from "@/navigation/sidebar/sidebar-items";

export function SearchDialog() {
  const [open, setOpen] = React.useState(false);
  const router = useRouter();

  React.useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key === "j" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);

  return (
    <>
      <Button
        onClick={() => setOpen(true)}
        variant="ghost"
        size="sm"
        className="workbench-search-trigger"
      >
        <Search data-icon="inline-start" />
        搜索页面
        <kbd className="hidden select-none items-center gap-1 rounded border bg-background px-1.5 font-medium sm:inline-flex">
          ⌘J
        </kbd>
      </Button>
      <CommandDialog open={open} onOpenChange={setOpen} title="搜索页面" description="搜索菜单和系统设置">
        <Command>
          <CommandInput placeholder="搜索菜单和系统设置…" />
          <CommandList>
            <CommandEmpty>没有匹配的页面</CommandEmpty>
            {sidebarItems.map(({ label, items }) => (
              <CommandGroup key={label} heading={label}>
                {items.map(({ title, url, icon: Icon }) => (
                  <CommandItem key={url} value={title} keywords={[label, url]} onSelect={() => {
                    setOpen(false);
                    router.push(url);
                  }}>
                    <Icon />
                    {title}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
            <CommandGroup heading="系统设置">
              {systemSettingsItems.map(({ key, label, icon: Icon }) => (
                <CommandItem key={key} value={label} keywords={["系统设置", key]} onSelect={() => {
                  setOpen(false);
                  openSystemSettings(key);
                }}>
                  <Icon />
                  {label}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </CommandDialog>
    </>
  );
}
