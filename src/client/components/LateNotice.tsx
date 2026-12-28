import { processingAtom } from "@/client/api/projects";
import { dataOf, useResult } from "@/client/api/use-result";
import { Notice } from "@/client/components/optic";

export const LateNotice = ({ projectId }: { readonly projectId: number }) => {
  const processing = dataOf(useResult(processingAtom(projectId)));
  return processing?.late === true ? (
    <Notice role="status" className="m-3 mb-0">
      This project sends so many events that its people, errors, recordings and
      charts are running behind. They catch up by themselves.
    </Notice>
  ) : null;
};
