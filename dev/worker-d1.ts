import { answeringD1 } from "./d1-over-http.ts";
import worker, { BasinFold } from "./worker.ts";

export default answeringD1(worker);
export { BasinFold as BasinFoldOnD1 };
