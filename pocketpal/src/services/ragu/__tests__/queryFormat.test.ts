import {formatRaguQuery} from '../queryFormat';

describe('formatRaguQuery', () => {
  it('matches the oMLX chat-template and EOS contract', () => {
    expect(formatRaguQuery('Hallo')).toBe(
      "<|im_start|>system\nRepresent the user's input.<|im_end|>\n" +
        '<|im_start|>user\nHallo<|im_end|>\n' +
        '<|im_start|>assistant\n<|endoftext|>',
    );
  });
});
