import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const __dirname = dirname(fileURLToPath(import.meta.url));
const compat = new FlatCompat({ baseDirectory: __dirname });

const eslintConfig = [
  // Same scope as the previous ESLint 8 `--ext .js,.jsx,.ts,.tsx` script.
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts", "**/*.cjs", "**/*.mjs"] },
  { files: ["**/*.{js,jsx,ts,tsx}"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
];

export default eslintConfig;
