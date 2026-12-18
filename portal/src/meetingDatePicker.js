import { createElement as h, useEffect, useRef, useState } from 'react';
import { format, isValid, parse } from 'date-fns';
import { CalendarDays } from 'lucide-react';
import { Calendar } from '../dist/ui/calendar.js';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../dist/ui/popover.js';
import { PortalButton, PortalInput } from './portalUi.js';

const displayFormat = 'dd MMM yyyy';

// Parse calendar days in local time and serialize only the date, without a UTC conversion.
const calendarDate = value => value ? new Date(`${value}T00:00:00`) : undefined;
const displayDate = value => value ? format(calendarDate(value), displayFormat) : '';

export function MeetingDatePicker({ value, max, disabled, error, onChange }) {
  const [enhanced, setEnhanced] = useState(false);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(() => displayDate(value));
  const nativeInput = useRef(null);
  const latest = calendarDate(max);

  useEffect(() => {
    // Preserve edits made before hydration, and keep the static form usable without scripts.
    const input = nativeInput.current;
    if (input && input.value !== value) {
      setText(displayDate(input.value));
      onChange(input.validity.valid ? input.value : '');
    }
    setEnhanced(true);
  }, []);

  if (!enhanced) {
    return h(PortalInput, { ref: nativeInput, id: 'meetingDate', name: 'meetingDate', type: 'date',
      defaultValue: value, max, required: true, disabled });
  }

  function typeDate(event) {
    const input = event.target.value;
    setText(input);
    const dateFormat = input.includes('/') ? 'dd/MM/yyyy' : displayFormat;
    const date = parse(input.trim(), dateFormat, latest);
    const valid = isValid(date) && format(date, dateFormat).toLowerCase() === input.trim().toLowerCase();
    const candidate = valid ? format(date, 'yyyy-MM-dd') : '';
    onChange(candidate && candidate <= max ? candidate : '');
  }

  function selectDate(date) {
    const selected = format(date, 'yyyy-MM-dd');
    setText(displayDate(selected));
    onChange(selected);
    setOpen(false);
  }

  return h(Popover, { open: open && !disabled, onOpenChange: setOpen },
    h(PopoverAnchor, { asChild: true },
      h('div', { className: 'relative min-w-0 meeting-date-picker' },
        h(PortalInput, { id: 'meetingDate', type: 'text', value: text, required: true, disabled,
          className: 'pr-11', placeholder: 'DD MMM YYYY', autoComplete: 'off',
          'aria-invalid': Boolean(error), 'aria-describedby': error ? 'meeting-date-error' : undefined,
          onChange: typeDate, onBlur: () => { if (value) setText(displayDate(value)); } }),
        h(PopoverTrigger, { asChild: true },
          h(PortalButton, { type: 'button', variant: 'ghost', size: 'icon', disabled,
            className: 'absolute inset-y-0 right-0 size-11 rounded-l-none text-muted-foreground',
            'aria-label': 'Choose meeting date' }, h(CalendarDays, { className: 'size-[18px]', 'aria-hidden': true }))),
        h('input', { type: 'hidden', name: 'meetingDate', value, disabled }))),
    h(PopoverContent, { align: 'start', className: 'w-auto overflow-hidden rounded-xl border-border p-0 shadow-lg', 'aria-label': 'Choose meeting date' },
      h(Calendar, { mode: 'single', required: true, selected: calendarDate(value),
        className: 'meeting-date-calendar [--cell-size:34px]',
        defaultMonth: calendarDate(value) || latest, endMonth: latest, today: latest,
        disabled: { after: latest }, autoFocus: true, onSelect: selectDate })));
}
