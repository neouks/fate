"use client";

export function setLocalStorageValue(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
      console.error("[localStorage] Failed to write value:", error);
    }
  }
}

export function getLocalStorageValue(key: string): string | null {
  try {
    const value = window.localStorage.getItem(key);
    if (value !== null || !/^fate[:_]/.test(key)) return value;
    return window.localStorage.getItem(key.replace(/^fate/, "series"));
  } catch {
    return null;
  }
}
