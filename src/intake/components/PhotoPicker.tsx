import { useId, type ChangeEvent } from 'react';

export type PhotoPickerProps = {
  onFilesSelected: (files: File[]) => void;
  disabled?: boolean;
  label?: string;
};

/**
 * Accessible multi-select photo picker supporting JPEG and HEIC/HEIF files.
 * Keeps all file reads strictly on-device.
 */
export function PhotoPicker({
  onFilesSelected,
  disabled = false,
  label = 'Pick photos from your album',
}: PhotoPickerProps) {
  const inputId = useId();

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const fileList = event.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    event.target.value = '';
    onFilesSelected(files);
  };

  return (
    <div>
      <label
        htmlFor={inputId}
        className={`intake-btn intake-btn-primary${disabled ? ' is-disabled' : ''}`}
      >
        <span aria-hidden="true">🖼</span>
        <span>{label}</span>
      </label>
      <input
        id={inputId}
        className="intake-visually-hidden"
        type="file"
        multiple
        accept="image/*,.heic,.heif"
        disabled={disabled}
        onChange={handleChange}
      />
    </div>
  );
}
