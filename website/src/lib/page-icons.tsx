import { createElement } from 'react';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react';
import {
  AiUserIcon,
  Alert02Icon,
  BookOpen01Icon,
  Brain02Icon,
  BubbleChatIcon,
  ChartRelationshipIcon,
  ComputerIcon,
  ComputerTerminal01Icon,
  File02Icon,
  FileCodeIcon,
  HelpCircleIcon,
  Layers01Icon,
  Link01Icon,
  McpServerIcon,
  Plug01Icon,
  PuzzleIcon,
  Rocket01Icon,
  SecurityCheckIcon,
  ServerStack01Icon,
  ServerStack02Icon,
  ShieldKeyIcon,
  SlidersHorizontalIcon,
  Task01Icon,
  UserMultipleIcon,
  ViewIcon,
} from '@hugeicons/core-free-icons';
import { brandIcons } from './connector-icons.mjs';

const hugeIcons: Record<string, IconSvgElement> = {
  'what-is-cotal': BookOpen01Icon,
  'getting-started': Rocket01Icon,
  'computers': ComputerIcon,
  'headless-cli': ServerStack02Icon,
  'installation': ComputerTerminal01Icon,
  'concepts': Layers01Icon,
  'chats-and-channels': BubbleChatIcon,
  'agents': AiUserIcon,
  'templates': File02Icon,
  'own-skills': BookOpen01Icon,
  'workflows': Task01Icon,
  'connect-apps': Plug01Icon,
  'connect-more-apps': McpServerIcon,
  'connect-other-chat-apps': McpServerIcon,
  'connect-mcp': McpServerIcon,
  'acp-clients': PuzzleIcon,
  'integrations': PuzzleIcon,
  'endpoints': Link01Icon,
  'spaces-and-teams': UserMultipleIcon,
  'access-and-permissions': ShieldKeyIcon,
  'modules': SlidersHorizontalIcon,
  'security': SecurityCheckIcon,
  'self-hosted-mesh': ComputerTerminal01Icon,
  'launch-agents': AiUserIcon,
  'define-a-team': FileCodeIcon,
  'watch-a-mesh': ViewIcon,
  'operate-and-upgrade': ServerStack01Icon,
  'architecture': ChartRelationshipIcon,
  'examples': BookOpen01Icon,
  'faq': HelpCircleIcon,
  'troubleshooting': Alert02Icon,
  'telemetry': ChartRelationshipIcon,
  'docs-for-agents': Brain02Icon,
  'overview': BookOpen01Icon,
  'cli': ComputerTerminal01Icon,
  'cli-startup': Rocket01Icon,
  'cli-agents': AiUserIcon,
  'cli-messaging': BubbleChatIcon,
  'cli-endpoints': Link01Icon,
  'cli-auth': ShieldKeyIcon,
  'cli-runs': Task01Icon,
  'mcp-tools': McpServerIcon,
  'agent-briefing': Brain02Icon,
  'agent-files': File02Icon,
  'manifest': FileCodeIcon,
  'channels-and-permissions': SecurityCheckIcon,
  'config': SlidersHorizontalIcon,
  'embedding': Layers01Icon,
  'mesh-commands': ServerStack01Icon,
};

export function renderPageIcon(name: string | undefined) {
  if (!name) return undefined;
  const brand = brandIcons.get(name);
  if (brand) {
    return createElement('img', {
      src: brand.src,
      alt: '',
      'aria-hidden': true,
      width: 16,
      height: 16,
      className: brand.mono
        ? 'size-4 shrink-0 object-contain dark:invert'
        : 'size-4 shrink-0 object-contain',
    });
  }
  const icon = hugeIcons[name];
  if (!icon) return undefined;
  return createElement(HugeiconsIcon, {
    icon,
    size: 16,
    strokeWidth: 1.5,
    color: 'currentColor',
    className: 'size-4 shrink-0',
    'aria-hidden': true,
  });
}
