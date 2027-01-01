import React from 'react';
import {View} from 'react-native';

import {ActivityIndicator, Card, ProgressBar, Text} from 'react-native-paper';

import {useTheme} from '../../hooks';
import {PROGRESS_STAGES} from './constants';
import {strings} from './strings';
import {createStyles} from './styles';
import type {RaguProgress} from './types';

interface ProgressIndicatorProps {
  progress: RaguProgress | null;
}

export const ProgressIndicator: React.FC<ProgressIndicatorProps> = ({
  progress,
}) => {
  const theme = useTheme();
  const styles = createStyles(theme);
  const stage = progress?.stage;
  const step = stage ? PROGRESS_STAGES.indexOf(stage) + 1 : 0;
  const label = stage
    ? strings.progress.stages[stage]
    : strings.progress.starting;

  return (
    <Card
      style={styles.progressCard}
      testID="documents-progress"
      accessibilityLiveRegion="polite">
      <Card.Content>
        <View style={styles.progressRow}>
          <ActivityIndicator size="small" color={theme.colors.primary} />
          <Text
            testID={stage ? `progress-stage-${stage}` : 'progress-stage-start'}>
            {label}
          </Text>
        </View>
        <ProgressBar
          progress={step / PROGRESS_STAGES.length}
          color={theme.colors.primary}
          style={styles.progressBar}
        />
      </Card.Content>
    </Card>
  );
};
