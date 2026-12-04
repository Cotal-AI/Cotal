export interface ScreenshotPlaceholderProps {
  title: string;
  description: string;
  screen?: string;
}

// Marks where a product screenshot belongs. It renders nothing until the screenshot exists, so a
// published page never shows an empty frame.
export function ScreenshotPlaceholder(_props: ScreenshotPlaceholderProps) {
  return null;
}
