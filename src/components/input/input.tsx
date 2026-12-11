import InputWrapper from '@/components/input/input-wrapper';
import { styled, TextField } from '@mui/material';
import React from 'react';

const StyledTextField = styled(TextField, {
  shouldForwardProp: (prop) => prop !== 'has_error' && prop !== 'custom_size' && prop !== 'custom_radius',
})<{ custom_size?: 'sm' | 'md'; custom_radius?: number; has_error?: boolean }>(
  ({ custom_radius, custom_size, disabled, has_error }) => ({
    background: disabled ? 'transparent' : 'var(--background-glass)',
    border: `1px solid var(${has_error ? '--error' : '--border'})`,
    boxShadow: has_error ? 'var(--input-shadow-error)' : undefined,
    borderRadius: custom_radius ?? 24,
    justifyContent: 'center',
    lineHeight: '18px',
    minHeight: custom_size === 'sm' ? 34 : 50,
    transition: 'border-color 0.3s ease, box-shadow 0.3s ease',

    '&:focus-within': {
      boxShadow: has_error ? 'var(--input-shadow-error), var(--input-shadow-focus)' : 'var(--input-shadow-focus)',
    },

    fieldset: {
      border: 'none',
    },

    '& .Mui-disabled': {
      WebkitTextFillColor: 'var(--text-primary)',
    },

    '& .MuiInputBase-root': {
      color: 'var(--text-secondary)',
      fontFamily: 'var(--font-inter), sans-serif',
    },

    '& .MuiInputBase-multiline': {
      padding: 0,
    },

    '& .MuiInputBase-input': {
      color: 'var(--text-primary)',
      fontSize: 16,
      lineHeight: '18px',
      minHeight: 0,
      padding: custom_size === 'sm' ? '4px 16px' : '12px 16px',

      '&::-webkit-outer-spin-button, &::-webkit-inner-spin-button': {
        '-webkit-appearance': 'none',
        margin: 0,
      },
      '&[type=number]': {
        '-moz-appearance': 'textfield',
      },
    },
  })
);

type InputProps = {
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
  endAdornment?: React.ReactNode;
  errorText?: string;
  hint?: React.ReactNode;
  /** Error styling without the inline message, for callers that show the message elsewhere. */
  invalid?: boolean;
  label?: React.ReactNode;
  max?: number;
  maxLength?: number;
  min?: number;
  minRows?: number;
  multiline?: boolean;
  name?: string;
  onBlur?: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  onChange?: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onKeyUp?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  placeholder?: string;
  radius?: number;
  size?: 'sm' | 'md';
  startAdornment?: React.ReactNode;
  step?: number | 'any';
  topRight?: React.ReactNode;
  type: 'text' | 'password' | 'email' | 'number';
  value?: string | number;
};

const Input: React.FC<InputProps> = ({
  ariaLabel,
  className,
  disabled,
  endAdornment,
  errorText,
  hint,
  invalid,
  label,
  max,
  maxLength,
  min,
  minRows,
  multiline,
  name,
  onBlur,
  onChange,
  onKeyDown,
  onKeyUp,
  placeholder,
  radius,
  size = 'md',
  startAdornment,
  step,
  topRight,
  type,
  value,
}) => (
  <InputWrapper
    className={className}
    disabled={disabled}
    errorText={errorText}
    hint={hint}
    label={label}
    topRight={topRight}
  >
    <StyledTextField
      custom_radius={radius}
      custom_size={size}
      disabled={disabled}
      has_error={invalid || !!errorText}
      error={invalid || !!errorText}
      minRows={minRows}
      multiline={multiline}
      name={name}
      onBlur={onBlur}
      onChange={onChange}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      placeholder={placeholder}
      slotProps={{
        htmlInput: {
          'aria-label': ariaLabel ?? (typeof label === 'string' ? label : undefined),
          max,
          maxLength,
          min,
          step,
        },
        input: { startAdornment, endAdornment },
      }}
      type={type}
      value={value}
      variant="outlined"
    />
  </InputWrapper>
);

export default Input;
