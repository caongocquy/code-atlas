export type EmbeddingProvider = {
  readonly id: string;
  readonly version: string;
  readonly dimensions: number;
  /** Group similar input lengths to reduce padding for batched local inference. */
  readonly preferLengthGroupedBatches?: boolean;

  isAvailable(): Promise<boolean>;

  embedBatch(texts: string[], signal?: AbortSignal): Promise<number[][]>;
  /** Explicit developer-selected providers must not silently downgrade on failure. */
  readonly required?: boolean;
  close?(): void | Promise<void>;

  countTokens?(text: string): Promise<number>;
};
