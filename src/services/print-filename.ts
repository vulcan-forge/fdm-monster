import { ConflictException } from "@/exceptions/runtime.exceptions";

const characterNames: Record<string, string> = { "\\": "backslash", '"': "double quote", "'": "apostrophe" };

/** All farm printers use filenames compatible with Sovol's power-loss recovery macro. */
export function assertPrintFilename(filePath: string): void {
  const characters = new Set<string>();
  let inFolder = false;
  let inFilename = false;
  const suggestion = filePath
    .split("/")
    .map((part, index, parts) => {
      const percentReplacement = Buffer.byteLength(part.replaceAll("%", "pct")) <= 255 ? "pct" : "-";
      return part.replace(/[%'"\\#*;\x00-\x1f\x7f]/g, (character) => {
        const code = character.charCodeAt(0);
        const label =
          code < 32 || code === 127
            ? `control character U+${code.toString(16).toUpperCase().padStart(4, "0")}`
            : (characterNames[character] ?? JSON.stringify(character));
        characters.add(label);
        if (index < parts.length - 1) inFolder = true;
        else inFilename = true;
        return character === "%" ? percentReplacement : "-";
      });
    })
    .join("/");
  if (characters.size) {
    const location = inFolder
      ? inFilename
        ? "file and folder names contain"
        : "folder name contains"
      : "filename contains";
    const why = characters.size === 1 ? "This character can" : "These characters can";
    throw new ConflictException(
      `Print blocked. The ${location} ${[...characters].join(", ")}. ${why} stop a Sovol print when it saves recovery data. Rename to ${JSON.stringify(suggestion)} and try again.`,
    );
  }
}
