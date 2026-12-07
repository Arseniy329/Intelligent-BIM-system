-- BIM-239: allow Fire Alarm Control Panel (ПКП, type = 'facp') in devices and rules.
alter table public.devices
  drop constraint if exists devices_type_check;

alter table public.devices
  add constraint devices_type_check
  check (
    type in (
      'smoke_detector',
      'heat_detector',
      'sounder',
      'manual_call_point',
      'facp'
    )
  );

alter table public.rules
  drop constraint if exists rules_device_type_check;

alter table public.rules
  add constraint rules_device_type_check
  check (
    device_type is null
    or device_type in (
      'smoke_detector',
      'heat_detector',
      'sounder',
      'manual_call_point',
      'facp'
    )
  );
