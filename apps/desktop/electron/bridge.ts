export const channels = {
  pickAppOrFile: "ec:pick-app-or-file",
  pickExportDirectory: "ec:pick-export-directory",
  revealInFinder: "ec:reveal-in-finder",
  copyText: "ec:copy-text",
} as const;

export interface DesktopBridge {
  getDroppedFilePath(file: File): string;
  pickAppOrFile(): Promise<string | null>;
  pickExportDirectory(): Promise<string | null>;
  revealInFinder(path: string): Promise<void>;
  copyText(text: string): Promise<void>;
}
