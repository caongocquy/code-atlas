export type EmbeddingProvider = {
  readonly id: string;
  readonly version: string;
  readonly dimensions: number;
  /** Group similar input lengths to reduce padding for batched local inference. */
  readonly preferLengthGroupedBatches?: boolean;

  isAvailable(): Promise<boolean>;

  embedBatch(texts: string[]): Promise<number[][]>;

  countTokens?(text: string): Promise<number>;
};
