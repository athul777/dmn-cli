// Shared `WorkflowOutputs` type pulled out so executor.ts and the cli
// glue can both consume it without a circular import.

/** Bag of symbolic outputs flowing forward between workflow steps.
 *  Production today populates `pr_number` only; new outputs surface as
 *  additional keys without changing the carrier shape. */
export type WorkflowOutputs = {
    pr_number?: number;
};
