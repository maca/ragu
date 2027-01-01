import React, {useState} from 'react';
import {Pressable, View} from 'react-native';

import {Button, Text} from 'react-native-paper';

import {useTheme} from '../../hooks';
import {strings} from './strings';
import {createStyles} from './styles';
import type {RaguModelOption} from './types';

interface ModelSelectorProps {
  label: string;
  testID: string;
  options: RaguModelOption[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}

export const ModelSelector: React.FC<ModelSelectorProps> = ({
  label,
  testID,
  options,
  value,
  onChange,
  disabled = false,
}) => {
  const theme = useTheme();
  const styles = createStyles(theme);
  const [open, setOpen] = useState(false);
  const selected = options.find(option => option.id === value);

  const toggle = () => {
    if (!disabled) {
      setOpen(previous => !previous);
    }
  };

  const select = (id: string) => {
    onChange(id);
    setOpen(false);
  };

  return (
    <View style={styles.selector} testID={testID}>
      <Text style={styles.selectorLabel}>{label}</Text>
      <Button
        testID={`${testID}-button`}
        mode="outlined"
        onPress={toggle}
        disabled={disabled || options.length === 0}
        icon={open ? 'chevron-up' : 'chevron-down'}
        contentStyle={styles.selectorButton}>
        {selected?.label ?? strings.models.choose}
      </Button>
      {open ? (
        <View style={styles.selectorOptions} testID={`${testID}-options`}>
          {options.map(option => {
            const isSelected = option.id === value;
            return (
              <Pressable
                key={option.id}
                testID={`${testID}-option-${option.id}`}
                accessibilityRole="radio"
                accessibilityState={{
                  selected: isSelected,
                  disabled: Boolean(option.disabled),
                }}
                disabled={option.disabled}
                onPress={() => select(option.id)}
                style={[
                  styles.selectorOption,
                  isSelected && styles.selectorOptionSelected,
                ]}>
                <Text style={styles.selectorOptionLabel}>{option.label}</Text>
                {option.detail ? (
                  <Text style={styles.selectorOptionDetail}>
                    {option.detail}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
};
