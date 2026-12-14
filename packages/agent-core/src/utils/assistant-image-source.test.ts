import { expect, test } from "vitest";
import { resolveAssistantImageSource } from "./assistant-image-source";

test.each(["https://media.example.net/chart.png", "data:image/png;base64,AAAA"])(
  "an image with its own URI is handled directly (%s)",
  (uri) => expect(resolveAssistantImageSource({ source: uri })).toEqual({ kind: "direct", uri }),
);

const root = "/work/notes";
const relative = "assets/figure.png";
test.each([
  { source: relative, root, path: relative, cwd: root },
  { source: `${root}/${relative}`, root, path: `${root}/${relative}`, cwd: root },
  { source: "/tmp/figure.png", root, path: "/tmp/figure.png", cwd: "/" },
  { source: "file:///tmp/render.png", root, path: "/tmp/render.png", cwd: "/" },
  { source: "~/pictures/figure.png", root, path: "~/pictures/figure.png", cwd: "~" },
  {
    source: "C:%5CNotes%5Cassets%5Cfigure.png",
    root: "C:/checkout",
    path: "C:/Notes/assets/figure.png",
    cwd: "C:/",
  },
  { source: "E:/notes/figure.png", root: "D:/work", path: "E:/notes/figure.png", cwd: "E:/" },
])("the Host reads $source with cwd $cwd", ({ source, root, path, cwd }) => {
  expect(resolveAssistantImageSource({ source, workspaceRoot: root })).toEqual({
    kind: "file_rpc",
    cwd,
    path,
  });
});
