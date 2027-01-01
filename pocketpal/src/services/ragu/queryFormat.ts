export const RAGU_QUERY_INSTRUCTION = "Represent the user's input.";

export function formatRaguQuery(question: string): string {
  return (
    '<|im_start|>system\n' +
    RAGU_QUERY_INSTRUCTION +
    '<|im_end|>\n<|im_start|>user\n' +
    question +
    '<|im_end|>\n<|im_start|>assistant\n<|endoftext|>'
  );
}
