// Throwaway spike: can Ink 8 render a 3-pane layout with a 5k-line log ring fast enough?
import React, { useState, useEffect } from "react";
import { Box, Text, render as inkRender } from "ink";
import { render } from "ink-testing-library";

const servers = Array.from({ length: 40 }, (_, i) => ({ name: `server-${i}`, status: i % 5 ? "connected" : "disconnected" }));
function App({ lines, sel }) {
  const visible = lines.slice(-20);
  return (
    <Box flexDirection="column" width={120} height={34}>
      <Box borderStyle="round" paddingX={1}><Text>mcp-hub · 127.0.0.1:37373 · ready</Text></Box>
      <Box flexGrow={1}>
        <Box flexDirection="column" width={34} borderStyle="single">
          {servers.slice(0, 24).map((s, i) => (
            <Text key={s.name} inverse={i === sel} color={s.status === "connected" ? "green" : "red"}>{(s.status === "connected" ? "● " : "✗ ") + s.name}</Text>
          ))}
        </Box>
        <Box flexDirection="column" flexGrow={1} borderStyle="single" overflow="hidden">
          {visible.map((l, i) => <Text key={i} wrap="truncate">{l}</Text>)}
        </Box>
      </Box>
      <Text dimColor>enter open · space toggle · s start/stop · / filter · ? help · q quit</Text>
    </Box>
  );
}
const ring = [];
for (let i = 0; i < 5000; i++) ring.push(`[info] server-${i % 40} log line ${i} lorem ipsum dolor sit amet`);
const { rerender, lastFrame } = render(<App lines={ring} sel={0} />);
const N = 500;
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  ring.push(`[warn] server-${i % 40} new line ${i}`); ring.shift();
  rerender(<App lines={ring} sel={i % 24} />);
}
const ms = (performance.now() - t0) / N;
console.log(`avg rerender+frame: ${ms.toFixed(2)} ms over ${N} updates`);
console.log(lastFrame().split("\n").slice(0, 6).join("\n"));
process.exit(0);
