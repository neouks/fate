"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import type { NavGroup } from "@/navigation/sidebar/sidebar-items";

export function NavMain({ items, onNavigate }: { items: readonly NavGroup[]; onNavigate: () => void }) {
  const pathname = usePathname();

  return (
    <SidebarContent role="navigation" aria-label="主菜单" className="app-sidebar-content">
      {items.map((group) => (
        <SidebarGroup key={group.label}>
          <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu aria-label={group.label}>
              {group.items.map(({ title, url, icon: Icon }) => {
                const active = pathname === url || pathname.startsWith(`${url}/`);
                return (
                  <SidebarMenuItem key={url}>
                    <SidebarMenuButton asChild tooltip={title} isActive={active}>
                      <Link href={url} prefetch={false} onNavigate={onNavigate} aria-label={title} aria-current={active ? "page" : undefined}>
                        <Icon />
                        <span className="workbench-nav-label">{title}</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
    </SidebarContent>
  );
}
