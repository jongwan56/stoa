/**
 * Lucide icons drawn as DOM SVG, with the classes lucide-react gives them (`lucide lucide-<name>`
 * and its aliases) so styles and tests select them the same way. Add an icon here to use it.
 */
import {
  AlertTriangle as AlertTriangleNode,
  Aperture as ApertureNode,
  Archive as ArchiveNode,
  ArrowBigUpDash as ArrowBigUpDashNode,
  ArrowBigUp as ArrowBigUpNode,
  ArrowDown as ArrowDownNode,
  ArrowLeft as ArrowLeftNode,
  ArrowLeftRight as ArrowLeftRightNode,
  ArrowRight as ArrowRightNode,
  ArrowRightToLine as ArrowRightToLineNode,
  ArrowUp as ArrowUpNode,
  ArrowUpRight as ArrowUpRightNode,
  Asterisk as AsteriskNode,
  AudioLines as AudioLinesNode,
  Bell as BellNode,
  BellOff as BellOffNode,
  Binary as BinaryNode,
  BotMessageSquare as BotMessageSquareNode,
  Bot as BotNode,
  Braces as BracesNode,
  CheckCheck as CheckCheckNode,
  CheckCircle2 as CheckCircle2Node,
  CheckCircle as CheckCircleNode,
  Check as CheckIconNode,
  Check as CheckNode,
  CheckSquare as CheckSquareNode,
  ChevronDown as ChevronDownIconNode,
  ChevronDown as ChevronDownNode,
  ChevronLeft as ChevronLeftNode,
  ChevronRight as ChevronRightIconNode,
  ChevronRight as ChevronRightNode,
  ChevronsUpDown as ChevronsUpDownIconNode,
  ChevronsUpDown as ChevronsUpDownNode,
  ChevronUp as ChevronUpIconNode,
  ChevronUp as ChevronUpNode,
  CircleAlert as CircleAlertNode,
  CircleCheck as CircleCheckNode,
  CircleDot as CircleDotNode,
  CircleFadingArrowUp as CircleFadingArrowUpNode,
  CircleHelp as CircleHelpNode,
  Circle as CircleNode,
  CirclePause as CirclePauseNode,
  CircleX as CircleXNode,
  ClipboardPaste as ClipboardPasteNode,
  Clock as ClockNode,
  CloudOff as CloudOffNode,
  Code as CodeNode,
  CodeXml as CodeXmlNode,
  Columns2 as Columns2Node,
  Columns3 as Columns3Node,
  Command as CommandNode,
  Compass as CompassNode,
  Copy as CopyNode,
  CopyPlus as CopyPlusNode,
  CornerDownLeft as CornerDownLeftNode,
  CornerDownRight as CornerDownRightNode,
  CornerUpLeft as CornerUpLeftNode,
  Cpu as CpuNode,
  Crop as CropNode,
  Database as DatabaseNode,
  Delete as DeleteNode,
  Download as DownloadNode,
  ExternalLink as ExternalLinkNode,
  Eye as EyeNode,
  EyeOff as EyeOffNode,
  Feather as FeatherNode,
  FileArchive as FileArchiveNode,
  FileCode as FileCodeNode,
  FileImage as FileImageNode,
  File as FileNode,
  FilePenLine as FilePenLineNode,
  FilePlus as FilePlusNode,
  FileSpreadsheet as FileSpreadsheetNode,
  FileSymlink as FileSymlinkNode,
  FileText as FileTextNode,
  Film as FilmNode,
  Fingerprint as FingerprintNode,
  FolderMinus as FolderMinusNode,
  Folder as FolderNode,
  FolderOpen as FolderOpenNode,
  FolderPlus as FolderPlusNode,
  Gauge as GaugeNode,
  GitBranch as GitBranchNode,
  GitCommitHorizontal as GitCommitHorizontalNode,
  GitPullRequest as GitPullRequestNode,
  Globe as GlobeNode,
  Hexagon as HexagonNode,
  History as HistoryNode,
  Image as ImageNode,
  ImageOff as ImageOffNode,
  Info as InfoNode,
  Keyboard as KeyboardNode,
  Layers as LayersNode,
  LayoutGrid as LayoutGridNode,
  Lightbulb as LightbulbNode,
  Link2 as Link2Node,
  Link2Off as Link2OffNode,
  ListPlus as ListPlusNode,
  ListTodo as ListTodoNode,
  ListTree as ListTreeNode,
  LoaderCircle as LoaderCircleNode,
  LocateFixed as LocateFixedNode,
  LockOpen as LockOpenNode,
  LogOut as LogOutNode,
  Mail as MailNode,
  Maximize2 as Maximize2Node,
  Menu as MenuNode,
  MessageCircleQuestionMark as MessageCircleQuestionMarkNode,
  MessageSquareCode as MessageSquareCodeNode,
  MessageSquare as MessageSquareNode,
  MessagesSquare as MessagesSquareNode,
  Mic as MicNode,
  MicOff as MicOffNode,
  MicVocal as MicVocalNode,
  Minimize2 as Minimize2Node,
  MonitorCheck as MonitorCheckNode,
  MonitorSmartphone as MonitorSmartphoneNode,
  MonitorUp as MonitorUpNode,
  MoonStar as MoonStarNode,
  MoreHorizontal as MoreHorizontalNode,
  MoreVertical as MoreVerticalNode,
  MousePointer2 as MousePointer2Node,
  MoveHorizontal as MoveHorizontalNode,
  Music2 as Music2Node,
  Orbit as OrbitNode,
  PanelLeftClose as PanelLeftCloseNode,
  PanelLeft as PanelLeftNode,
  PanelRightClose as PanelRightCloseNode,
  PanelRight as PanelRightNode,
  PanelsTopLeft as PanelsTopLeftNode,
  Paperclip as PaperclipNode,
  Pencil as PencilNode,
  PenTool as PenToolNode,
  PhoneOff as PhoneOffNode,
  Play as PlayNode,
  Plus as PlusNode,
  Pointer as PointerNode,
  Puzzle as PuzzleNode,
  RefreshCw as RefreshCwNode,
  RotateCcw as RotateCcwNode,
  RotateCw as RotateCwNode,
  RotateCwSquare as RotateCwSquareNode,
  Rows2 as Rows2Node,
  Rows3 as Rows3Node,
  Scan as ScanNode,
  Scissors as ScissorsNode,
  Search as SearchNode,
  Server as ServerNode,
  Settings2 as Settings2Node,
  Settings as SettingsNode,
  ShieldAlert as ShieldAlertNode,
  ShieldCheck as ShieldCheckNode,
  ShieldEllipsis as ShieldEllipsisNode,
  Shield as ShieldNode,
  ShieldOff as ShieldOffNode,
  ShieldPlus as ShieldPlusNode,
  ShieldQuestionMark as ShieldQuestionMarkNode,
  SlidersHorizontal as SlidersHorizontalNode,
  Sparkles as SparklesNode,
  Split as SplitNode,
  SquareArrowOutUpRight as SquareArrowOutUpRightNode,
  Square as SquareNode,
  SquarePen as SquarePenNode,
  SquarePlus as SquarePlusNode,
  SquareSlash as SquareSlashNode,
  SquareTerminal as SquareTerminalNode,
  Summary as SummaryNode,
  Tag as TagNode,
  Terminal as TerminalNode,
  TerminalSquare as TerminalSquareNode,
  Touchpad as TouchpadNode,
  Trash2 as Trash2Node,
  TriangleAlert as TriangleAlertNode,
  Undo2 as Undo2Node,
  Upload as UploadNode,
  UserPlus as UserPlusNode,
  WifiOff as WifiOffNode,
  Workflow as WorkflowNode,
  Wrench as WrenchNode,
  XCircle as XCircleNode,
  X as XIconNode,
  X as XNode,
  Zap as ZapNode,
  ZoomIn as ZoomInNode,
  ZoomOut as ZoomOutNode,
} from "lucide";
import { icon } from "./icon";

export const AlertTriangle = icon(
  "lucide lucide-triangle-alert lucide-alert-triangle",
  AlertTriangleNode,
);
export const Aperture = icon("lucide lucide-aperture", ApertureNode);
export const Archive = icon("lucide lucide-archive", ArchiveNode);
export const ArrowBigUp = icon("lucide lucide-arrow-big-up", ArrowBigUpNode);
export const ArrowBigUpDash = icon("lucide lucide-arrow-big-up-dash", ArrowBigUpDashNode);
export const ArrowDown = icon("lucide lucide-arrow-down", ArrowDownNode);
export const ArrowLeft = icon("lucide lucide-arrow-left", ArrowLeftNode);
export const ArrowLeftRight = icon("lucide lucide-arrow-left-right", ArrowLeftRightNode);
export const ArrowRight = icon("lucide lucide-arrow-right", ArrowRightNode);
export const ArrowRightToLine = icon("lucide lucide-arrow-right-to-line", ArrowRightToLineNode);
export const ArrowUp = icon("lucide lucide-arrow-up", ArrowUpNode);
export const ArrowUpRight = icon("lucide lucide-arrow-up-right", ArrowUpRightNode);
export const Asterisk = icon("lucide lucide-asterisk", AsteriskNode);
export const AudioLines = icon("lucide lucide-audio-lines", AudioLinesNode);
export const Bell = icon("lucide lucide-bell", BellNode);
export const BellOff = icon("lucide lucide-bell-off", BellOffNode);
export const Binary = icon("lucide lucide-binary", BinaryNode);
export const Bot = icon("lucide lucide-bot", BotNode);
export const BotMessageSquare = icon("lucide lucide-bot-message-square", BotMessageSquareNode);
export const Braces = icon("lucide lucide-braces lucide-curly-braces", BracesNode);
export const Check = icon("lucide lucide-check", CheckNode);
export const CheckCheck = icon("lucide lucide-check-check", CheckCheckNode);
export const CheckCircle = icon(
  "lucide lucide-circle-check-big lucide-check-circle",
  CheckCircleNode,
);
export const CheckCircle2 = icon(
  "lucide lucide-circle-check lucide-check-circle-2",
  CheckCircle2Node,
);
export const CheckIcon = icon("lucide lucide-check", CheckIconNode);
export const CheckSquare = icon(
  "lucide lucide-square-check-big lucide-check-square",
  CheckSquareNode,
);
export const ChevronDown = icon("lucide lucide-chevron-down", ChevronDownNode);
export const ChevronDownIcon = icon("lucide lucide-chevron-down", ChevronDownIconNode);
export const ChevronLeft = icon("lucide lucide-chevron-left", ChevronLeftNode);
export const ChevronRight = icon("lucide lucide-chevron-right", ChevronRightNode);
export const ChevronRightIcon = icon("lucide lucide-chevron-right", ChevronRightIconNode);
export const ChevronUp = icon("lucide lucide-chevron-up", ChevronUpNode);
export const ChevronUpIcon = icon("lucide lucide-chevron-up", ChevronUpIconNode);
export const ChevronsUpDown = icon("lucide lucide-chevrons-up-down", ChevronsUpDownNode);
export const ChevronsUpDownIcon = icon("lucide lucide-chevrons-up-down", ChevronsUpDownIconNode);
export const Circle = icon("lucide lucide-circle", CircleNode);
export const CircleAlert = icon("lucide lucide-circle-alert lucide-alert-circle", CircleAlertNode);
export const CircleCheck = icon(
  "lucide lucide-circle-check lucide-check-circle-2",
  CircleCheckNode,
);
export const CircleDot = icon("lucide lucide-circle-dot", CircleDotNode);
export const CircleFadingArrowUp = icon(
  "lucide lucide-circle-fading-arrow-up",
  CircleFadingArrowUpNode,
);
export const CircleHelp = icon(
  "lucide lucide-circle-question-mark lucide-help-circle lucide-circle-help",
  CircleHelpNode,
);
export const CirclePause = icon("lucide lucide-circle-pause lucide-pause-circle", CirclePauseNode);
export const CircleX = icon("lucide lucide-circle-x lucide-x-circle", CircleXNode);
export const ClipboardPaste = icon("lucide lucide-clipboard-paste", ClipboardPasteNode);
export const Clock = icon("lucide lucide-clock", ClockNode);
export const CloudOff = icon("lucide lucide-cloud-off", CloudOffNode);
export const Code = icon("lucide lucide-code", CodeNode);
export const CodeXml = icon("lucide lucide-code-xml lucide-code-2", CodeXmlNode);
export const Columns2 = icon("lucide lucide-columns-2 lucide-columns", Columns2Node);
export const Columns3 = icon("lucide lucide-columns-3 lucide-panels-left-right", Columns3Node);
export const Command = icon("lucide lucide-command", CommandNode);
export const Compass = icon("lucide lucide-compass", CompassNode);
export const Crop = icon("lucide lucide-crop", CropNode);
export const Copy = icon("lucide lucide-copy", CopyNode);
export const CopyPlus = icon("lucide lucide-copy-plus", CopyPlusNode);
export const CornerDownLeft = icon("lucide lucide-corner-down-left", CornerDownLeftNode);
export const CornerDownRight = icon("lucide lucide-corner-down-right", CornerDownRightNode);
export const CornerUpLeft = icon("lucide lucide-corner-up-left", CornerUpLeftNode);
export const Cpu = icon("lucide lucide-cpu", CpuNode);
export const Database = icon("lucide lucide-database", DatabaseNode);
export const Delete = icon("lucide lucide-delete", DeleteNode);
export const Download = icon("lucide lucide-download", DownloadNode);
export const ExternalLink = icon("lucide lucide-external-link", ExternalLinkNode);
export const Eye = icon("lucide lucide-eye", EyeNode);
export const EyeOff = icon("lucide lucide-eye-off", EyeOffNode);
export const Feather = icon("lucide lucide-feather", FeatherNode);
export const File = icon("lucide lucide-file", FileNode);
export const FileArchive = icon("lucide lucide-file-archive", FileArchiveNode);
export const FileCode = icon("lucide lucide-file-code", FileCodeNode);
export const FileImage = icon("lucide lucide-file-image", FileImageNode);
export const FilePenLine = icon("lucide lucide-file-pen-line", FilePenLineNode);
export const FilePlus = icon("lucide lucide-file-plus", FilePlusNode);
export const FileSpreadsheet = icon("lucide lucide-file-spreadsheet", FileSpreadsheetNode);
export const FileSymlink = icon("lucide lucide-file-symlink", FileSymlinkNode);
export const FileText = icon("lucide lucide-file-text", FileTextNode);
export const Film = icon("lucide lucide-film", FilmNode);
export const Fingerprint = icon(
  "lucide lucide-fingerprint-pattern lucide-fingerprint",
  FingerprintNode,
);
export const Folder = icon("lucide lucide-folder", FolderNode);
export const FolderMinus = icon("lucide lucide-folder-minus", FolderMinusNode);
export const FolderOpen = icon("lucide lucide-folder-open", FolderOpenNode);
export const FolderPlus = icon("lucide lucide-folder-plus", FolderPlusNode);
export const Gauge = icon("lucide lucide-gauge", GaugeNode);
export const GitBranch = icon("lucide lucide-git-branch", GitBranchNode);
export const GitCommitHorizontal = icon(
  "lucide lucide-git-commit-horizontal lucide-git-commit",
  GitCommitHorizontalNode,
);
export const GitPullRequest = icon("lucide lucide-git-pull-request", GitPullRequestNode);
export const Globe = icon("lucide lucide-globe", GlobeNode);
export const Hexagon = icon("lucide lucide-hexagon", HexagonNode);
export const History = icon("lucide lucide-rotate-ccw-clock lucide-history", HistoryNode);
export const Image = icon("lucide lucide-image", ImageNode);
export const ImageOff = icon("lucide lucide-image-off", ImageOffNode);
export const Info = icon("lucide lucide-info", InfoNode);
export const Keyboard = icon("lucide lucide-keyboard", KeyboardNode);
export const Layers = icon("lucide lucide-layers lucide-layers-3", LayersNode);
export const LayoutGrid = icon("lucide lucide-layout-grid", LayoutGridNode);
export const Lightbulb = icon("lucide lucide-lightbulb", LightbulbNode);
export const Link2 = icon("lucide lucide-link-2", Link2Node);
export const Link2Off = icon("lucide lucide-link-2-off", Link2OffNode);
export const ListPlus = icon("lucide lucide-list-plus", ListPlusNode);
export const ListTodo = icon("lucide lucide-list-todo", ListTodoNode);
export const ListTree = icon("lucide lucide-list-tree", ListTreeNode);
export const LoaderCircle = icon("lucide lucide-loader-circle lucide-loader-2", LoaderCircleNode);
export const LocateFixed = icon("lucide lucide-locate-fixed", LocateFixedNode);
export const LockOpen = icon("lucide lucide-lock-open", LockOpenNode);
export const LogOut = icon("lucide lucide-log-out", LogOutNode);
export const Mail = icon("lucide lucide-mail", MailNode);
export const Maximize2 = icon("lucide lucide-maximize-2", Maximize2Node);
export const Menu = icon("lucide lucide-menu", MenuNode);
export const MessageCircleQuestionMark = icon(
  "lucide lucide-message-circle-question-mark lucide-message-circle-question",
  MessageCircleQuestionMarkNode,
);
export const MessageSquare = icon("lucide lucide-message-square", MessageSquareNode);
export const MessageSquareCode = icon("lucide lucide-message-square-code", MessageSquareCodeNode);
export const MessagesSquare = icon("lucide lucide-messages-square", MessagesSquareNode);
export const Mic = icon("lucide lucide-mic", MicNode);
export const MicOff = icon("lucide lucide-mic-off", MicOffNode);
export const MicVocal = icon("lucide lucide-mic-vocal lucide-mic-2", MicVocalNode);
export const Minimize2 = icon("lucide lucide-minimize-2", Minimize2Node);
export const MonitorCheck = icon("lucide lucide-monitor-check", MonitorCheckNode);
export const MonitorSmartphone = icon("lucide lucide-monitor-smartphone", MonitorSmartphoneNode);
export const MonitorUp = icon("lucide lucide-monitor-up", MonitorUpNode);
export const MoonStar = icon("lucide lucide-moon-star", MoonStarNode);
export const MoreHorizontal = icon(
  "lucide lucide-ellipsis lucide-more-horizontal",
  MoreHorizontalNode,
);
export const MoreVertical = icon(
  "lucide lucide-ellipsis-vertical lucide-more-vertical",
  MoreVerticalNode,
);
export const MousePointer2 = icon("lucide lucide-mouse-pointer-2", MousePointer2Node);
export const MoveHorizontal = icon("lucide lucide-move-horizontal", MoveHorizontalNode);
export const Music2 = icon("lucide lucide-music-2", Music2Node);
export const Orbit = icon("lucide lucide-orbit", OrbitNode);
export const PanelsTopLeft = icon("lucide lucide-panels-top-left", PanelsTopLeftNode);
export const PanelLeft = icon("lucide lucide-panel-left lucide-sidebar", PanelLeftNode);
export const PanelLeftClose = icon(
  "lucide lucide-panel-left-close lucide-sidebar-close",
  PanelLeftCloseNode,
);
export const PanelRight = icon("lucide lucide-panel-right", PanelRightNode);
export const PanelRightClose = icon("lucide lucide-panel-right-close", PanelRightCloseNode);
export const Paperclip = icon("lucide lucide-paperclip", PaperclipNode);
export const PenTool = icon("lucide lucide-pen-tool", PenToolNode);
export const Pencil = icon("lucide lucide-pencil", PencilNode);
export const PhoneOff = icon("lucide lucide-phone-off", PhoneOffNode);
export const Play = icon("lucide lucide-play", PlayNode);
export const Plus = icon("lucide lucide-plus", PlusNode);
export const Pointer = icon("lucide lucide-pointer", PointerNode);
export const Puzzle = icon("lucide lucide-puzzle", PuzzleNode);
export const RefreshCw = icon("lucide lucide-refresh-cw", RefreshCwNode);
export const RotateCcw = icon("lucide lucide-rotate-ccw", RotateCcwNode);
export const RotateCwSquare = icon("lucide lucide-rotate-cw-square", RotateCwSquareNode);
export const RotateCw = icon("lucide lucide-rotate-cw", RotateCwNode);
export const Rows2 = icon("lucide lucide-rows-2 lucide-rows", Rows2Node);
export const Rows3 = icon("lucide lucide-rows-3 lucide-panels-top-bottom", Rows3Node);
export const Scan = icon("lucide lucide-scan", ScanNode);
export const Scissors = icon("lucide lucide-scissors", ScissorsNode);
export const Search = icon("lucide lucide-search", SearchNode);
export const Server = icon("lucide lucide-server", ServerNode);
export const Settings = icon("lucide lucide-settings", SettingsNode);
export const Settings2 = icon("lucide lucide-settings-2", Settings2Node);
export const Shield = icon("lucide lucide-shield", ShieldNode);
export const ShieldAlert = icon("lucide lucide-shield-alert", ShieldAlertNode);
export const ShieldCheck = icon("lucide lucide-shield-check", ShieldCheckNode);
export const ShieldEllipsis = icon("lucide lucide-shield-ellipsis", ShieldEllipsisNode);
export const ShieldOff = icon("lucide lucide-shield-off", ShieldOffNode);
export const ShieldPlus = icon("lucide lucide-shield-plus", ShieldPlusNode);
export const ShieldQuestionMark = icon(
  "lucide lucide-shield-question-mark lucide-shield-question",
  ShieldQuestionMarkNode,
);
export const SlidersHorizontal = icon("lucide lucide-sliders-horizontal", SlidersHorizontalNode);
export const Sparkles = icon("lucide lucide-sparkles lucide-stars", SparklesNode);
export const Split = icon("lucide lucide-split", SplitNode);
export const Square = icon("lucide lucide-square", SquareNode);
export const SquareArrowOutUpRight = icon(
  "lucide lucide-square-arrow-out-up-right lucide-arrow-up-right-from-square",
  SquareArrowOutUpRightNode,
);
export const SquarePen = icon(
  "lucide lucide-square-pen lucide-pen-box lucide-edit lucide-pen-square",
  SquarePenNode,
);
export const SquarePlus = icon("lucide lucide-square-plus lucide-plus-square", SquarePlusNode);
export const SquareSlash = icon("lucide lucide-square-slash lucide-slash-square", SquareSlashNode);
export const SquareTerminal = icon(
  "lucide lucide-square-terminal lucide-terminal-square",
  SquareTerminalNode,
);
export const Summary = icon("lucide lucide-summary", SummaryNode);
export const Tag = icon("lucide lucide-tag", TagNode);
export const Terminal = icon("lucide lucide-terminal", TerminalNode);
export const TerminalSquare = icon(
  "lucide lucide-square-terminal lucide-terminal-square",
  TerminalSquareNode,
);
export const Touchpad = icon("lucide lucide-touchpad", TouchpadNode);
export const Trash2 = icon("lucide lucide-trash lucide-trash-2", Trash2Node);
export const TriangleAlert = icon(
  "lucide lucide-triangle-alert lucide-alert-triangle",
  TriangleAlertNode,
);
export const Undo2 = icon("lucide lucide-undo-2", Undo2Node);
export const Upload = icon("lucide lucide-upload", UploadNode);
export const UserPlus = icon("lucide lucide-user-plus", UserPlusNode);
export const WifiOff = icon("lucide lucide-wifi-off", WifiOffNode);
export const Workflow = icon("lucide lucide-workflow", WorkflowNode);
export const Wrench = icon("lucide lucide-wrench", WrenchNode);
export const X = icon("lucide lucide-x", XNode);
export const XCircle = icon("lucide lucide-circle-x lucide-x-circle", XCircleNode);
export const XIcon = icon("lucide lucide-x", XIconNode);
export const Zap = icon("lucide lucide-zap", ZapNode);
export const ZoomIn = icon("lucide lucide-zoom-in", ZoomInNode);
export const ZoomOut = icon("lucide lucide-zoom-out", ZoomOutNode);
