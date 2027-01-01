import React, {useState} from 'react';
import {Pressable, View} from 'react-native';

import {Text} from 'react-native-paper';

import {useTheme} from '../../hooks';
import {kindLabel, strings} from './strings';
import {createStyles} from './styles';
import type {RaguSource} from './types';

interface SourceCardProps {
  source: RaguSource;
  index: number;
}

export const SourceCard: React.FC<SourceCardProps> = ({source, index}) => {
  const theme = useTheme();
  const styles = createStyles(theme);
  const [expanded, setExpanded] = useState(false);
  const mail = source.mail;
  const title = mail?.subject ?? source.path;

  return (
    <View style={styles.sourceCard} testID={`source-card-${index}`}>
      <Pressable
        testID={`source-toggle-${index}`}
        accessibilityRole="button"
        accessibilityState={{expanded}}
        onPress={() => setExpanded(previous => !previous)}
        style={styles.sourceHeader}>
        <View style={styles.sourceTopRow}>
          <View style={styles.kindBadge}>
            <Text testID={`source-kind-${index}`} style={styles.kindBadgeText}>
              {kindLabel(source.kind)}
            </Text>
          </View>
          <Text testID={`source-page-${index}`} style={styles.sourceMeta}>
            {strings.sources.page(source.page)}
          </Text>
          <Text testID={`source-score-${index}`} style={styles.sourceMeta}>
            {strings.sources.score(source.score)}
          </Text>
        </View>
        <Text style={styles.sourceTitle}>{title}</Text>
        {mail?.subject ? (
          <Text testID={`source-path-${index}`} style={styles.sourceSubtitle}>
            {source.path}
          </Text>
        ) : null}
        <Text style={styles.sourceToggle}>
          {expanded ? strings.sources.hide : strings.sources.show}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={styles.sourceDetails} testID={`source-details-${index}`}>
          {mail?.from ? (
            <Text testID={`source-from-${index}`} style={styles.sourceMeta}>
              {strings.sources.from(mail.from)}
            </Text>
          ) : null}
          {mail?.date ? (
            <Text testID={`source-date-${index}`} style={styles.sourceMeta}>
              {strings.sources.date(mail.date)}
            </Text>
          ) : null}
          {mail?.thread ? (
            <Text testID={`source-thread-${index}`} style={styles.sourceMeta}>
              {strings.sources.thread(mail.thread)}
            </Text>
          ) : null}
          <Text testID={`source-route-${index}`} style={styles.sourceMeta}>
            {strings.sources.route(source.route)}
          </Text>
          <Text
            testID={`source-text-${index}`}
            style={styles.sourceText}
            selectable>
            {source.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
};
