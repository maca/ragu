import React from 'react';
import {View} from 'react-native';

import {ActivityIndicator, Button, Card, Text} from 'react-native-paper';

import {useTheme} from '../../hooks';
import {strings} from './strings';
import {createStyles} from './styles';
import type {RaguIndexStatus} from './types';

interface IndexStatusCardProps {
  status: RaguIndexStatus;
  importing: boolean;
  onImport?: () => void;
}

export const IndexStatusCard: React.FC<IndexStatusCardProps> = ({
  status,
  importing,
  onImport,
}) => {
  const theme = useTheme();
  const styles = createStyles(theme);
  const state = importing ? 'importing' : status.state;
  const metadata = status.metadata;

  const actionLabel =
    state === 'importing'
      ? strings.index.importingAction
      : state === 'ready'
        ? strings.index.replace
        : state === 'error'
          ? strings.index.retry
          : strings.index.import;

  return (
    <Card style={styles.card} testID="index-status">
      <Card.Content style={styles.cardContent}>
        <View style={styles.row}>
          <Text variant="titleMedium" style={styles.sectionTitle}>
            {strings.index.title}
          </Text>
          {state === 'importing' ? (
            <ActivityIndicator size="small" color={theme.colors.primary} />
          ) : null}
        </View>

        <Text
          testID="index-state"
          style={state === 'error' ? styles.errorText : styles.metadata}>
          {state === 'missing'
            ? strings.index.missing
            : state === 'importing'
              ? strings.index.importing
              : state === 'error'
                ? strings.index.error
                : strings.index.ready}
        </Text>

        {status.fileName ? (
          <Text testID="index-file" style={styles.metadata}>
            {status.fileName}
          </Text>
        ) : null}

        {state === 'error' && status.message ? (
          <Text testID="index-error" style={styles.errorText}>
            {status.message}
          </Text>
        ) : null}

        {state === 'ready' && metadata ? (
          <View style={styles.cardContent}>
            <Text testID="index-embedder" style={styles.metadata}>
              {metadata.embedder}
            </Text>
            <View style={styles.rowWrap}>
              <Text testID="index-documents" style={styles.metadata}>
                {strings.index.documents(metadata.documents)}
              </Text>
              <Text testID="index-pages" style={styles.metadata}>
                {strings.index.pages(metadata.pages)}
              </Text>
              <Text testID="index-dimensions" style={styles.metadata}>
                {strings.index.dimensions(metadata.vectorDimensions)}
              </Text>
              <Text testID="index-layout" style={styles.metadata}>
                {metadata.layout}
              </Text>
            </View>
          </View>
        ) : null}

        <Button
          testID="import-index-button"
          mode="contained-tonal"
          onPress={onImport}
          disabled={!onImport || state === 'importing'}
          loading={state === 'importing'}>
          {actionLabel}
        </Button>
      </Card.Content>
    </Card>
  );
};
