import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useRef } from "react";

import { usePageShortcuts } from "@/client/components/optic";
import { useDebouncedDraft } from "@/client/hooks/useDebouncedDraft";

const trim = (value: string) => value.trim();

export const SearchBand = ({
  value,
  label,
  placeholder,
  pending = false,
  onCommit,
}: {
  readonly value: string;
  readonly label: string;
  readonly placeholder: string;
  readonly pending?: boolean;
  readonly onCommit: (value: string) => void;
}) => {
  const [draft, setDraft] = useDebouncedDraft(value, onCommit, trim);
  const input = useRef<HTMLInputElement>(null);
  usePageShortcuts({
    "/": () => {
      input.current?.focus();
    },
  });
  return (
    <form
      role="search"
      aria-label={label}
      className="o-search oh-find"
      onSubmit={(event) => {
        event.preventDefault();
        onCommit(trim(draft));
      }}
    >
      <label className="o-q">
        <MagnifyingGlassIcon aria-hidden />
        <input
          ref={input}
          type="search"
          aria-label={placeholder}
          placeholder={placeholder}
          value={draft}
          readOnly={pending}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
        />
      </label>
      {draft === "" ? (
        <kbd className="oh-kbd" aria-hidden>
          /
        </kbd>
      ) : null}
      {draft === "" ? null : (
        <button
          type="button"
          className="o-btn o-btn-quiet o-icon-btn oh-clear"
          aria-label={`Clear ${label}`}
          onClick={() => {
            setDraft("");
            onCommit("");
            input.current?.focus();
          }}
        >
          <XIcon aria-hidden />
        </button>
      )}
    </form>
  );
};
