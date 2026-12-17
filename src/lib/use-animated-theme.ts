
/**
 * Animated light/dark toggle — circular reveal expanding from the toggle
 * button itself, powered by `react-theme-switch-animation` and synced with
 * next-themes (controlled mode).
 *
 * IMPORTANT: the component using this hook must be mounted only once the
 * resolved theme is known (`resolvedTheme !== undefined`), otherwise the
 * library's internal class effect would briefly strip the `dark` class on
 * first mount and flash for dark users. `isDark` is therefore passed in as
 * an argument rather than read internally.
 */

import { useTheme } from 'next-themes';
import { useModeAnimation, ThemeAnimationType } from 'react-theme-switch-animation';

export function useAnimatedThemeToggle(isDark: boolean) {
  const { setTheme } = useTheme();

  const { ref, toggleSwitchTheme } = useModeAnimation({
    animationType: ThemeAnimationType.CIRCLE,
    duration: 700,
    easing: 'ease-in-out',
    isDarkMode: isDark,
    onDarkModeChange: (dark) => setTheme(dark ? 'dark' : 'light'),
  });

  return { ref, toggleSwitchTheme };
}
