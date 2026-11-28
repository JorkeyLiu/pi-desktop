export type InteractionRuntime = {
  nextToastId: () => number;
};

/** Ephemeral coordination for user interactions; durable state stays in Zustand. */
export function createInteractionRuntime(): InteractionRuntime {
  let toastSequence = 0;
  return {
    nextToastId: () => ++toastSequence,
  };
}
