import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Semantic typography tokens (`--text-*` in styles.css) are font sizes, not text colors.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "caption",
            "meta",
            "control",
            "description",
            "detail",
            "ui",
            "draft",
            "title",
            "heading",
            "display",
            "code",
          ],
        },
      ],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
