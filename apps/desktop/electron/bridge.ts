export const channels = {
  pickAppOrFile: "ec:pick-app-or-file",
  pickExportDirectory: "ec:pick-export-directory",
  revealInFinder: "ec:reveal-in-finder",
  copyText: "ec:copy-text",
  setTheme: "ec:set-theme",
} as const;

export type Theme = "light" | "dark" | "system";

export interface DesktopBridge {
  initialTheme?: Theme;
  getDroppedFilePath(file: File): string;
  pickAppOrFile(kind?: "membership-backup"): Promise<string | null>;
  pickExportDirectory(kind?: "source" | "destination"): Promise<string | null>;
  revealInFinder(path: string): Promise<void>;
  copyText(text: string): Promise<void>;
  setTheme(theme: Theme): Promise<void>;
}
