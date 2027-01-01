import React from 'react';

import {act, fireEvent, render, waitFor} from '../../../../jest/test-utils';
import {DocumentsScreen} from '../DocumentsScreen';
import {PROGRESS_STAGES} from '../constants';
import {
  FIXTURE_CHAT_MODELS,
  FIXTURE_EMBEDDING_MODELS,
  FIXTURE_INDEX_STATUS,
  FIXTURE_METADATA,
  createMockDocumentsService,
  fixtureSourcesFor,
} from '../mocks/documentsMock';
import {strings} from '../strings';
import type {
  DocumentsScreenProps,
  RaguDocumentsService,
  RaguIndexMetadata,
  RaguProgress,
  RaguSource,
} from '../types';

const renderScreen = (props: Partial<DocumentsScreenProps> = {}) => {
  const service = props.service ?? createMockDocumentsService();
  return render(
    <DocumentsScreen
      service={service}
      indexStatus={FIXTURE_INDEX_STATUS}
      embeddingModels={FIXTURE_EMBEDDING_MODELS}
      chatModels={FIXTURE_CHAT_MODELS}
      {...props}
    />,
    {withSafeArea: true},
  );
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function createManualService() {
  let onProgress: ((progress: RaguProgress) => void) | undefined;
  let resolveAsk!: (value: {answer: string; sources: RaguSource[]}) => void;
  let rejectAsk!: (reason?: unknown) => void;
  const ask = jest.fn(
    (
      _question: string,
      progress?: (next: RaguProgress) => void,
    ): Promise<{answer: string; sources: RaguSource[]}> => {
      onProgress = progress;
      return new Promise((resolve, reject) => {
        resolveAsk = resolve;
        rejectAsk = reject;
      });
    },
  );
  const service: RaguDocumentsService = {ask};
  return {
    service,
    ask,
    emit(stage: RaguProgress['stage']) {
      act(() => {
        onProgress?.({stage});
      });
    },
    resolve(result: {answer: string; sources: RaguSource[]}) {
      resolveAsk(result);
    },
    reject(error: unknown) {
      rejectAsk(error);
    },
  };
}

describe('DocumentsScreen', () => {
  it('renders index metadata and model selectors', () => {
    const {getByTestId} = renderScreen();

    expect(getByTestId('index-state')).toHaveTextContent(strings.index.ready);
    expect(getByTestId('index-embedder')).toHaveTextContent(
      FIXTURE_METADATA.embedder,
    );
    expect(getByTestId('index-documents')).toHaveTextContent('4 documents');
    expect(getByTestId('index-pages')).toHaveTextContent('5 pages');
    expect(getByTestId('index-dimensions')).toHaveTextContent(
      '4096 dimensions',
    );
    expect(getByTestId('embedding-model-selector-button')).toHaveTextContent(
      /Qwen3-VL-Embedding-8B \(Q4\)/,
    );
    expect(getByTestId('chat-model-selector-button')).toHaveTextContent(
      /Qwen2.5-3B-Instruct \(Q4\)/,
    );
  });

  it('imports an index when missing and shows importing state', async () => {
    const pending = deferred<RaguIndexMetadata>();
    const onImportIndex = jest.fn(() => pending.promise);
    const {getByTestId} = renderScreen({
      indexStatus: {state: 'missing'},
      onImportIndex,
    });

    expect(getByTestId('index-state')).toHaveTextContent(strings.index.missing);
    expect(getByTestId('documents-question-input').props.editable).toBe(false);

    fireEvent.press(getByTestId('import-index-button'));
    expect(onImportIndex).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(getByTestId('index-state')).toHaveTextContent(
        strings.index.importing,
      );
    });

    await act(async () => {
      pending.resolve(FIXTURE_METADATA);
    });

    await waitFor(() => {
      expect(getByTestId('index-state')).toHaveTextContent(strings.index.ready);
    });
    expect(getByTestId('index-embedder')).toHaveTextContent(
      FIXTURE_METADATA.embedder,
    );
    expect(getByTestId('documents-question-input').props.editable).toBe(true);
  });

  it('shows an import error and retries', async () => {
    const onImportIndex = jest
      .fn()
      .mockRejectedValueOnce(new Error('Invalid index file'))
      .mockResolvedValueOnce(FIXTURE_METADATA);
    const {getByTestId} = renderScreen({
      indexStatus: {state: 'missing'},
      onImportIndex,
    });

    fireEvent.press(getByTestId('import-index-button'));

    await waitFor(() => {
      expect(getByTestId('index-error')).toHaveTextContent(
        'Invalid index file',
      );
    });
    expect(getByTestId('index-state')).toHaveTextContent(strings.index.error);
    expect(getByTestId('import-index-button')).toHaveTextContent(
      strings.index.retry,
    );

    fireEvent.press(getByTestId('import-index-button'));
    await waitFor(() => {
      expect(getByTestId('index-state')).toHaveTextContent(strings.index.ready);
    });
  });

  it('changes embedding and chat model selection', () => {
    const onEmbeddingModelChange = jest.fn();
    const onChatModelChange = jest.fn();
    const {getByTestId, queryByTestId} = renderScreen({
      onEmbeddingModelChange,
      onChatModelChange,
    });

    expect(queryByTestId('embedding-model-selector-options')).toBeNull();
    fireEvent.press(getByTestId('embedding-model-selector-button'));
    expect(getByTestId('embedding-model-selector-options')).toBeTruthy();
    fireEvent.press(
      getByTestId('embedding-model-selector-option-qwen3-vl-embedding-8b-8bit'),
    );

    expect(onEmbeddingModelChange).toHaveBeenCalledWith(
      'qwen3-vl-embedding-8b-8bit',
    );
    expect(getByTestId('embedding-model-selector-button')).toHaveTextContent(
      /Qwen3-VL-Embedding-8B \(8-bit\)/,
    );
    expect(queryByTestId('embedding-model-selector-options')).toBeNull();

    fireEvent.press(getByTestId('chat-model-selector-button'));
    fireEvent.press(getByTestId('chat-model-selector-option-gemma-3-4b-it-q4'));
    expect(onChatModelChange).toHaveBeenCalledWith('gemma-3-4b-it-q4');
    expect(getByTestId('chat-model-selector-button')).toHaveTextContent(
      /Gemma 3 4B IT \(Q4\)/,
    );
  });

  it('keeps ask disabled until an index is ready and the question is non-empty', () => {
    const missing = renderScreen({indexStatus: {state: 'missing'}});
    expect(
      missing.getByTestId('documents-ask-button').props.accessibilityState
        .disabled,
    ).toBe(true);
    expect(missing.getByTestId('documents-question-input').props.editable).toBe(
      false,
    );
    missing.unmount();

    const {getByTestId} = renderScreen();
    expect(
      getByTestId('documents-ask-button').props.accessibilityState.disabled,
    ).toBe(true);

    fireEvent.changeText(getByTestId('documents-question-input'), '   ');
    expect(
      getByTestId('documents-ask-button').props.accessibilityState.disabled,
    ).toBe(true);

    fireEvent.changeText(
      getByTestId('documents-question-input'),
      'What is in the index?',
    );
    expect(
      getByTestId('documents-ask-button').props.accessibilityState.disabled,
    ).toBe(false);
  });

  it('submits a question, reports every progress stage and renders exact sources', async () => {
    const manual = createManualService();
    const {getByTestId, queryByTestId} = renderScreen({
      service: manual.service,
    });

    fireEvent.changeText(
      getByTestId('documents-question-input'),
      '  What is the total due on the consulting invoice?  ',
    );
    fireEvent.press(getByTestId('documents-ask-button'));

    await waitFor(() => {
      expect(manual.ask).toHaveBeenCalledTimes(1);
    });
    expect(manual.ask.mock.calls[0][0]).toBe(
      'What is the total due on the consulting invoice?',
    );
    expect(typeof manual.ask.mock.calls[0][1]).toBe('function');
    expect(getByTestId('documents-progress')).toBeTruthy();
    expect(getByTestId('progress-stage-start')).toHaveTextContent(
      strings.progress.starting,
    );

    for (const stage of PROGRESS_STAGES) {
      manual.emit(stage);
      expect(getByTestId(`progress-stage-${stage}`)).toHaveTextContent(
        strings.progress.stages[stage],
      );
    }

    const answer =
      'The consulting invoice INV-2026-042 has a total due of EUR 240.00.';
    const sources = fixtureSourcesFor(
      'What is the total due on the consulting invoice?',
    );
    expect(sources).toHaveLength(1);

    await act(async () => {
      manual.resolve({answer, sources});
    });

    await waitFor(() => {
      expect(getByTestId('documents-answer')).toHaveTextContent(answer);
    });
    expect(queryByTestId('documents-progress')).toBeNull();
    expect(queryByTestId('documents-error')).toBeNull();
    expect(getByTestId('documents-sources-header')).toHaveTextContent(
      'Sources (1)',
    );
    expect(getByTestId('source-kind-0')).toHaveTextContent('Mail');
    expect(getByTestId('source-page-0')).toHaveTextContent('Page 1');
    expect(getByTestId('source-score-0')).toHaveTextContent('Score 1.000');
    expect(getByTestId('source-path-0')).toHaveTextContent(
      '/fixture/Mail/invoice.eml',
    );
    expect(queryByTestId('source-card-1')).toBeNull();
  });

  it('expands and collapses source cards with document and mail details', async () => {
    const manual = createManualService();
    const {getByTestId, queryByTestId} = renderScreen({
      service: manual.service,
    });
    const mailSource = fixtureSourcesFor(
      'What is the total due on the consulting invoice?',
    )[0];
    const documentSource = fixtureSourcesFor(
      'Welche Kaution steht im Mietvertrag?',
    )[0];

    fireEvent.changeText(getByTestId('documents-question-input'), 'Anything');
    fireEvent.press(getByTestId('documents-ask-button'));
    await waitFor(() => {
      expect(manual.ask).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      manual.resolve({
        answer: 'Answer with sources.',
        sources: [mailSource, documentSource],
      });
    });
    await waitFor(() => {
      expect(getByTestId('documents-answer')).toHaveTextContent(
        'Answer with sources.',
      );
    });
    expect(getByTestId('documents-sources-header')).toHaveTextContent(
      'Sources (2)',
    );
    expect(queryByTestId('source-details-0')).toBeNull();
    expect(queryByTestId('source-text-0')).toBeNull();
    expect(
      getByTestId('source-toggle-0').props.accessibilityState.expanded,
    ).toBe(false);

    fireEvent.press(getByTestId('source-toggle-0'));
    expect(getByTestId('source-details-0')).toBeTruthy();
    expect(getByTestId('source-text-0')).toHaveTextContent(mailSource.text);
    expect(getByTestId('source-from-0')).toHaveTextContent(
      `From: ${mailSource.mail?.from}`,
    );
    expect(getByTestId('source-date-0')).toHaveTextContent(
      `Date: ${mailSource.mail?.date}`,
    );
    expect(getByTestId('source-thread-0')).toHaveTextContent(
      `Thread: ${mailSource.mail?.thread}`,
    );
    expect(getByTestId('source-route-0')).toHaveTextContent('Route: mail');
    expect(
      getByTestId('source-toggle-0').props.accessibilityState.expanded,
    ).toBe(true);

    fireEvent.press(getByTestId('source-toggle-0'));
    expect(queryByTestId('source-details-0')).toBeNull();

    fireEvent.press(getByTestId('source-toggle-1'));
    expect(getByTestId('source-text-1')).toHaveTextContent(documentSource.text);
    expect(getByTestId('source-route-1')).toHaveTextContent('Route: scan');
    expect(queryByTestId('source-from-1')).toBeNull();
    expect(getByTestId('source-kind-1')).toHaveTextContent('Document');
  });

  it('shows an ask error and allows a retry', async () => {
    const manual = createManualService();
    const {getByTestId, queryByTestId} = renderScreen({
      service: manual.service,
    });

    fireEvent.changeText(
      getByTestId('documents-question-input'),
      'What is the total due?',
    );
    fireEvent.press(getByTestId('documents-ask-button'));
    await waitFor(() => {
      expect(manual.ask).toHaveBeenCalledTimes(1);
    });
    manual.emit('embedding');

    await act(async () => {
      manual.reject(new Error('Embedding model failed'));
    });

    await waitFor(() => {
      expect(getByTestId('documents-error-message')).toHaveTextContent(
        'Embedding model failed',
      );
    });
    expect(queryByTestId('documents-progress')).toBeNull();
    expect(
      getByTestId('documents-ask-button').props.accessibilityState.disabled,
    ).toBe(false);

    fireEvent.press(getByTestId('documents-ask-button'));
    await waitFor(() => {
      expect(manual.ask).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      manual.resolve({answer: 'Retried answer', sources: []});
    });

    await waitFor(() => {
      expect(getByTestId('documents-answer')).toHaveTextContent(
        'Retried answer',
      );
    });
    expect(queryByTestId('documents-error')).toBeNull();
    expect(getByTestId('documents-no-sources')).toHaveTextContent(
      strings.answer.noSources,
    );
  });
});
