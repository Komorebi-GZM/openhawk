import { useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Btn, CopyButton, PanelHead } from "@/client/components/optic";
import { withKeys } from "@/client/lib/react-keys";

const COLORS = {
  plain: undefined,
  keyword: "text-(--o-accent-text)",
  string: "text-(--o-good)",
  name: "text-(--o-warn)",
} as const;

type Piece = readonly [color: keyof typeof COLORS, text: string];

const INSTALL_COMMAND: readonly Piece[] = [["plain", "npm install posthog-js"]];

const initSnippet = (token: string, origin: string): readonly Piece[] => [
  ["keyword", "import"],
  ["plain", " posthog "],
  ["keyword", "from"],
  ["plain", " "],
  ["string", '"posthog-js"'],
  ["plain", ";\n\nposthog.init("],
  ["string", `"${token}"`],
  ["plain", ", {\n  "],
  ["name", "api_host"],
  ["plain", ": "],
  ["string", `"${origin}"`],
  ["plain", ",\n  "],
  ["name", "defaults"],
  ["plain", ": "],
  ["string", '"2025-11-30"'],
  ["plain", ",\n});"],
];

const Code = ({
  pieces,
  copyLabel,
  successMessage,
  scrollLabel,
}: {
  readonly pieces: readonly Piece[];
  readonly copyLabel: string;
  readonly successMessage: string;
  readonly scrollLabel?: string;
}) => (
  <div className="oh-code">
    <pre
      {...(scrollLabel === undefined
        ? {}
        : { role: "region", "aria-label": scrollLabel, tabIndex: 0 })}
    >
      {withKeys(pieces, ([, text]) => text).map(
        ({ key, item: [color, text] }) => (
          <span key={key} className={COLORS[color]}>
            {text}
          </span>
        ),
      )}
    </pre>
    <CopyButton
      value={pieces.map(([, text]) => text).join("")}
      label={copyLabel}
      iconOnly
      successMessage={successMessage}
    />
  </div>
);

export const ProjectToken = ({
  token,
  onReplace,
}: {
  readonly token: string;
  readonly onReplace: () => void;
}) => (
  <section className="oh-code-section">
    <PanelHead
      title="Project token"
      actions={
        <Btn size="sm" onClick={onReplace}>
          Use existing token…
        </Btn>
      }
    />
    <Code
      pieces={[["plain", token]]}
      copyLabel="Copy token"
      successMessage="Copied the token."
    />
  </section>
);

export const Step = ({
  title,
  text,
  children,
}: {
  readonly title: string;
  readonly text?: string;
  readonly children: ReactNode;
}) => (
  <li className="px-(--o-pad) py-5 text-(length:--o-t-sm) leading-5 shadow-[inset_0_1px_0_var(--o-line)]">
    <h3 className="m-0 font-semibold">{title}</h3>
    {text === undefined ? null : (
      <p className="mt-1! mb-0! text-(--o-ink-2)">{text}</p>
    )}
    <div className="mt-3">{children}</div>
  </li>
);

export const InstallSteps = ({
  token,
  note,
  children,
}: {
  readonly token: string;
  readonly note?: ReactNode;
  readonly children?: ReactNode;
}) => {
  const { origin } = useRouter();
  return (
    <ol className="m-0 list-none p-0">
      <Step title="1. Install the package">
        <Code
          pieces={INSTALL_COMMAND}
          copyLabel="Copy command"
          successMessage="Copied the command."
        />
      </Step>
      <Step
        title="2. Add it to your website"
        text="Paste this where your app starts in the browser, not on the server: instrumentation-client.ts in Next.js 15.3 or newer, a <script> in Astro, or inside defineNuxtPlugin in a .client.ts plugin in Nuxt."
      >
        <Code
          pieces={initSnippet(token, origin)}
          copyLabel="Copy snippet"
          successMessage="Copied the snippet."
          scrollLabel="JavaScript snippet"
        />
        {note}
      </Step>
      {children}
    </ol>
  );
};

export const InstallCode = ({ token }: { readonly token: string }) => (
  <section className="oh-code-section">
    <PanelHead title="Install code" />
    <InstallSteps token={token} />
  </section>
);
