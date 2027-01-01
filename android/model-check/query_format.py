#!/usr/bin/env python3
"""The exact oMLX Qwen3-VL-Embedding-8B text-query prompt.

The model card's Qwen3VLEmbedder wraps a text with a system instruction and a
chat template, then the tokenizer appends <|endoftext|> (id 151643). oMLX logs
"Hello" as 21 tokens, which is the 20-token template plus that EOS token, and
two inputs as 47 tokens (21 + 26).

llama.rn tokenizes a completion prompt with add_special=False and
parse_special=True, so the EOS token is passed as the literal token text at the
end of the prompt.
"""
INSTRUCTION = "Represent the user's input."
EOS_TOKEN = "<|endoftext|>"


def query_prompt(question: str) -> str:
    return (
        "<|im_start|>system\n"
        + INSTRUCTION
        + "<|im_end|>\n"
        + "<|im_start|>user\n"
        + question
        + "<|im_end|>\n"
        + "<|im_start|>assistant\n"
        + EOS_TOKEN
    )
