const languageSuffixes = [
  "astro css htm html less sass scss svelte vue",
  "c cc cpp cxx cs go h hpp java kt kts php py rb rs swift",
  "cjs cts js jsx mjs mts ts tsx",
  "bash env fish lua sh zsh",
  "gql gradle graphql ini json jsonc lock proto sql toml xml yaml yml",
  "md mdx txt",
].join(" ");

export const ASSISTANT_FILE_EXTENSIONS: ReadonlySet<string> = new Set(languageSuffixes.split(" "));
