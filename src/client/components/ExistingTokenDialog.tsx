import { Exit } from "effect";
import { useState } from "react";
import { toast } from "sonner";

import { setProjectToken } from "@/client/api/projects";
import { errorMessage } from "@/client/api/request";
import { useAction } from "@/client/api/use-result";
import { Btn, GlassDialog, Notice } from "@/client/components/optic";
import { Field, FieldError, FieldLabel } from "@/client/components/ui/field";
import { Input } from "@/client/components/ui/input";

export const ExistingTokenDialog = ({
  projectId,
  onClose,
}: {
  readonly projectId: number;
  readonly onClose: () => void;
}) => {
  const [token, setToken] = useState("");
  const save = useAction(setProjectToken(projectId));
  return (
    <GlassDialog
      title="Use existing token"
      description="Paste the project token your app already sends. OpenHawk then records the events sent with it."
      busy={save.pending}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (token.trim() !== "") {
            void save.run(token.trim()).then((exit) => {
              if (Exit.isSuccess(exit)) {
                onClose();
                toast.success("Saved the project token.");
              }
            });
          }
        }}
      >
        <Field>
          <FieldLabel htmlFor="existing-token">Project token</FieldLabel>
          <Input
            id="existing-token"
            value={token}
            placeholder="phc_..."
            autoComplete="off"
            readOnly={save.pending}
            spellCheck={false}
            aria-invalid={save.failed}
            aria-describedby="existing-token-warning"
            onChange={(event) => {
              setToken(event.target.value);
            }}
          />
          {save.failed ? (
            <FieldError>{errorMessage(save.error)}</FieldError>
          ) : null}
        </Field>
        <Notice id="existing-token-warning">
          Apps still sending the current token will stop being recorded.
        </Notice>
        <div className="o-dialog-actions">
          <Btn variant="quiet" disabled={save.pending} onClick={onClose}>
            Cancel
          </Btn>
          <Btn
            type="submit"
            variant="primary"
            pending={save.pending}
            disabled={token.trim() === ""}
          >
            Save token
          </Btn>
        </div>
      </form>
    </GlassDialog>
  );
};
