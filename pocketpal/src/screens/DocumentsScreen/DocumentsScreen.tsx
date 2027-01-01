import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ScrollView, View} from 'react-native';

import {Button, Card, Text, TextInput} from 'react-native-paper';
import {SafeAreaView} from 'react-native-safe-area-context';

import {useTheme} from '../../hooks';
import {DEFAULT_CHAT_MODELS, DEFAULT_EMBEDDING_MODELS} from './constants';
import {IndexStatusCard} from './IndexStatusCard';
import {ModelSelector} from './ModelSelector';
import {ProgressIndicator} from './ProgressIndicator';
import {SourceCard} from './SourceCard';
import {strings} from './strings';
import {createStyles} from './styles';
import type {
  DocumentsScreenProps,
  RaguIndexStatus,
  RaguProgress,
  RaguSource,
} from './types';

const errorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim()) {
    return error;
  }
  return fallback;
};

interface AskResult {
  answer: string;
  sources: RaguSource[];
}

export const DocumentsScreen: React.FC<DocumentsScreenProps> = ({
  service,
  indexStatus,
  onImportIndex,
  embeddingModels = DEFAULT_EMBEDDING_MODELS,
  chatModels = DEFAULT_CHAT_MODELS,
  embeddingModel,
  chatModel,
  onEmbeddingModelChange,
  onChatModelChange,
}) => {
  const theme = useTheme();
  const styles = createStyles(theme);
  const mountedRef = useRef(true);
  const [status, setStatus] = useState<RaguIndexStatus>(
    indexStatus ?? {state: 'missing'},
  );
  const [importing, setImporting] = useState(false);
  const [internalEmbeddingModel, setInternalEmbeddingModel] = useState<
    string | undefined
  >(undefined);
  const [internalChatModel, setInternalChatModel] = useState<
    string | undefined
  >(undefined);
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [progress, setProgress] = useState<RaguProgress | null>(null);
  const [result, setResult] = useState<AskResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (indexStatus) {
      setStatus(indexStatus);
    }
  }, [indexStatus]);

  const selectedEmbeddingModel =
    embeddingModel ?? internalEmbeddingModel ?? embeddingModels[0]?.id ?? '';
  const selectedChatModel =
    chatModel ?? internalChatModel ?? chatModels[0]?.id ?? '';

  const handleEmbeddingModelChange = useCallback(
    (id: string) => {
      setInternalEmbeddingModel(id);
      onEmbeddingModelChange?.(id);
    },
    [onEmbeddingModelChange],
  );

  const handleChatModelChange = useCallback(
    (id: string) => {
      setInternalChatModel(id);
      onChatModelChange?.(id);
    },
    [onChatModelChange],
  );

  const handleImport = useCallback(async () => {
    if (!onImportIndex || importing) {
      return;
    }
    setImporting(true);
    try {
      const metadata = await onImportIndex();
      if (!mountedRef.current) {
        return;
      }
      if (metadata) {
        setStatus(previous => ({
          state: 'ready',
          metadata,
          fileName: previous.fileName,
        }));
      } else {
        setStatus(previous =>
          previous.metadata
            ? {
                state: 'ready',
                metadata: previous.metadata,
                fileName: previous.fileName,
              }
            : previous,
        );
      }
    } catch (importError) {
      if (!mountedRef.current) {
        return;
      }
      setStatus({
        state: 'error',
        message: errorMessage(importError, strings.errors.unknown),
      });
    } finally {
      if (mountedRef.current) {
        setImporting(false);
      }
    }
  }, [importing, onImportIndex]);

  const trimmedQuestion = question.trim();
  const indexReady = status.state === 'ready' && !importing;
  const canAsk = indexReady && !asking && trimmedQuestion.length > 0;

  const handleAsk = useCallback(async () => {
    if (!canAsk) {
      return;
    }
    setAsking(true);
    setProgress(null);
    setError(null);
    setResult(null);
    try {
      const response = await service.ask(trimmedQuestion, nextProgress => {
        if (mountedRef.current) {
          setProgress(nextProgress);
        }
      });
      if (!mountedRef.current) {
        return;
      }
      setResult({answer: response.answer, sources: response.sources});
    } catch (askError) {
      if (!mountedRef.current) {
        return;
      }
      setError(errorMessage(askError, strings.errors.unknown));
    } finally {
      if (mountedRef.current) {
        setAsking(false);
        setProgress(null);
      }
    }
  }, [canAsk, service, trimmedQuestion]);

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <Text variant="headlineSmall" style={styles.title}>
            {strings.title}
          </Text>
          <Text style={styles.subtitle}>{strings.subtitle}</Text>
        </View>

        <IndexStatusCard
          status={status}
          importing={importing}
          onImport={onImportIndex ? handleImport : undefined}
        />

        <Card style={styles.card} testID="models-card">
          <Card.Content style={styles.cardContent}>
            <Text variant="titleMedium" style={styles.sectionTitle}>
              {strings.models.title}
            </Text>
            <ModelSelector
              label={strings.models.embedding}
              testID="embedding-model-selector"
              options={embeddingModels}
              value={selectedEmbeddingModel}
              onChange={handleEmbeddingModelChange}
            />
            <ModelSelector
              label={strings.models.chat}
              testID="chat-model-selector"
              options={chatModels}
              value={selectedChatModel}
              onChange={handleChatModelChange}
            />
          </Card.Content>
        </Card>

        <Card style={styles.card} testID="question-card">
          <Card.Content style={styles.cardContent}>
            <TextInput
              testID="documents-question-input"
              mode="outlined"
              style={styles.input}
              label={strings.question.label}
              placeholder={strings.question.placeholder}
              value={question}
              onChangeText={setQuestion}
              editable={indexReady && !asking}
              disabled={!indexReady || asking}
              multiline
            />
            <Button
              testID="documents-ask-button"
              mode="contained"
              onPress={handleAsk}
              disabled={!canAsk}
              loading={asking}>
              {asking ? strings.question.asking : strings.question.ask}
            </Button>
          </Card.Content>
        </Card>

        {asking ? <ProgressIndicator progress={progress} /> : null}

        {error ? (
          <Card style={styles.card} testID="documents-error">
            <Card.Content>
              <Text testID="documents-error-message" style={styles.errorText}>
                {error}
              </Text>
            </Card.Content>
          </Card>
        ) : null}

        {result ? (
          <View style={styles.cardContent} testID="documents-answer-section">
            <Card style={styles.card}>
              <Card.Content style={styles.cardContent}>
                <Text variant="titleMedium" style={styles.sectionTitle}>
                  {strings.answer.title}
                </Text>
                <Text
                  testID="documents-answer"
                  style={styles.answerText}
                  selectable>
                  {result.answer}
                </Text>
              </Card.Content>
            </Card>
            <Text
              variant="titleSmall"
              style={styles.sourcesHeader}
              testID="documents-sources-header">
              {strings.answer.sources(result.sources.length)}
            </Text>
            {result.sources.length === 0 ? (
              <Text testID="documents-no-sources" style={styles.metadata}>
                {strings.answer.noSources}
              </Text>
            ) : (
              result.sources.map((source, index) => (
                <SourceCard
                  key={`${source.hash}-${source.page}-${index}`}
                  source={source}
                  index={index}
                />
              ))
            )}
          </View>
        ) : null}

        {!asking && !error && !result ? (
          <Text testID="documents-empty-answer" style={styles.metadata}>
            {strings.answer.empty}
          </Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
};
