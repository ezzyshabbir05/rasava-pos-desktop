import type { ComponentType, SVGProps } from 'react';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react';
import {
  Alert02Icon as HI_Alert02Icon,
  ArrowDataTransferHorizontalIcon as HI_ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon as HI_ArrowDown01Icon,
  ArrowLeft01Icon as HI_ArrowLeft01Icon,
  BarChartIcon as HI_BarChartIcon,
  BookOpen01Icon as HI_BookOpen01Icon,
  CalculatorIcon as HI_CalculatorIcon,
  Calendar03Icon as HI_Calendar03Icon,
  Cancel01Icon as HI_Cancel01Icon,
  CheckmarkCircle02Icon as HI_CheckmarkCircle02Icon,
  CircleIcon as HI_CircleIcon,
  Clock01Icon as HI_Clock01Icon,
  CloudOffIcon as HI_CloudOffIcon,
  Copy01Icon as HI_Copy01Icon,
  CreditCardIcon as HI_CreditCardIcon,
  Delete02Icon as HI_Delete02Icon,
  DeliveryTruck01Icon as HI_DeliveryTruck01Icon,
  Download01Icon as HI_Download01Icon,
  FileValidationIcon as HI_FileValidationIcon,
  FireIcon as HI_FireIcon,
  GiftIcon as HI_GiftIcon,
  GitMergeIcon as HI_GitMergeIcon,
  HashtagIcon as HI_HashtagIcon,
  InformationCircleIcon as HI_InformationCircleIcon,
  Invoice01Icon as HI_Invoice01Icon,
  Key01Icon as HI_Key01Icon,
  LinkBackwardIcon as HI_LinkBackwardIcon,
  LinkSquare02Icon as HI_LinkSquare02Icon,
  Logout01Icon as HI_Logout01Icon,
  MinusSignIcon as HI_MinusSignIcon,
  Moon02Icon as HI_Moon02Icon,
  Note01Icon as HI_Note01Icon,
  PauseCircleIcon as HI_PauseCircleIcon,
  PercentIcon as HI_PercentIcon,
  PlayCircleIcon as HI_PlayCircleIcon,
  PlusSignIcon as HI_PlusSignIcon,
  PrinterIcon as HI_PrinterIcon,
  RefreshIcon as HI_RefreshIcon,
  Restaurant01Icon as HI_Restaurant01Icon,
  Scissor01Icon as HI_Scissor01Icon,
  Search01Icon as HI_Search01Icon,
  Settings01Icon as HI_Settings01Icon,
  ShoppingBag01Icon as HI_ShoppingBag01Icon,
  SlidersHorizontalIcon as HI_SlidersHorizontalIcon,
  SquareIcon as HI_SquareIcon,
  StarIcon as HI_StarIcon,
  Sun03Icon as HI_Sun03Icon,
  Task01Icon as HI_Task01Icon,
  UnavailableIcon as HI_UnavailableIcon,
  Undo02Icon as HI_Undo02Icon,
  UserAdd01Icon as HI_UserAdd01Icon,
  UserEdit01Icon as HI_UserEdit01Icon,
  UserGroupIcon as HI_UserGroupIcon,
  ViewIcon as HI_ViewIcon,
  ViewOffIcon as HI_ViewOffIcon,
  Wallet01Icon as HI_Wallet01Icon,
  Wifi01Icon as HI_Wifi01Icon,
  WifiDisconnected01Icon as HI_WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons';

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'color'> & {
  size?: number | string;
  color?: string;
  absoluteStrokeWidth?: boolean;
};

function createIcon(iconData: IconSvgElement, displayName: string): ComponentType<IconProps> {
  const Icon = ({ size = 24, strokeWidth = 1.8, color = 'currentColor', absoluteStrokeWidth, ...props }: IconProps) => {
    const sw = typeof strokeWidth === 'number' ? strokeWidth : Number(strokeWidth) || 1.8;
    return (
      <HugeiconsIcon
        icon={iconData}
        size={size}
        strokeWidth={sw}
        color={color}
        absoluteStrokeWidth={absoluteStrokeWidth}
        {...props}
      />
    );
  };
  Icon.displayName = displayName;
  return Icon;
}

export const AlertTriangle = createIcon(HI_Alert02Icon, 'AlertTriangle');
export const ArrowLeft = createIcon(HI_ArrowLeft01Icon, 'ArrowLeft');
export const ArrowRightLeft = createIcon(HI_ArrowDataTransferHorizontalIcon, 'ArrowRightLeft');
export const Ban = createIcon(HI_UnavailableIcon, 'Ban');
export const BarChart3 = createIcon(HI_BarChartIcon, 'BarChart3');
export const BookOpenText = createIcon(HI_BookOpen01Icon, 'BookOpenText');
export const Calculator = createIcon(HI_CalculatorIcon, 'Calculator');
export const CalendarClock = createIcon(HI_Calendar03Icon, 'CalendarClock');
export const CheckCircle2 = createIcon(HI_CheckmarkCircle02Icon, 'CheckCircle2');
export const ChevronDown = createIcon(HI_ArrowDown01Icon, 'ChevronDown');
export const Circle = createIcon(HI_CircleIcon, 'Circle');
export const ClipboardList = createIcon(HI_Task01Icon, 'ClipboardList');
export const Clock = createIcon(HI_Clock01Icon, 'Clock');
export const CloudOff = createIcon(HI_CloudOffIcon, 'CloudOff');
export const Copy = createIcon(HI_Copy01Icon, 'Copy');
export const CreditCard = createIcon(HI_CreditCardIcon, 'CreditCard');
export const Download = createIcon(HI_Download01Icon, 'Download');
export const ExternalLink = createIcon(HI_LinkSquare02Icon, 'ExternalLink');
export const Eye = createIcon(HI_ViewIcon, 'Eye');
export const EyeOff = createIcon(HI_ViewOffIcon, 'EyeOff');
export const FileCheck2 = createIcon(HI_FileValidationIcon, 'FileCheck2');
export const Flame = createIcon(HI_FireIcon, 'Flame');
export const Gift = createIcon(HI_GiftIcon, 'Gift');
export const GitMerge = createIcon(HI_GitMergeIcon, 'GitMerge');
export const Hash = createIcon(HI_HashtagIcon, 'Hash');
export const Info = createIcon(HI_InformationCircleIcon, 'Info');
export const KeyRound = createIcon(HI_Key01Icon, 'KeyRound');
export const LogOut = createIcon(HI_Logout01Icon, 'LogOut');
export const Minus = createIcon(HI_MinusSignIcon, 'Minus');
export const Moon = createIcon(HI_Moon02Icon, 'Moon');
export const PauseCircle = createIcon(HI_PauseCircleIcon, 'PauseCircle');
export const Percent = createIcon(HI_PercentIcon, 'Percent');
export const PlayCircle = createIcon(HI_PlayCircleIcon, 'PlayCircle');
export const Plus = createIcon(HI_PlusSignIcon, 'Plus');
export const Printer = createIcon(HI_PrinterIcon, 'Printer');
export const Receipt = createIcon(HI_Invoice01Icon, 'Receipt');
export const RefreshCw = createIcon(HI_RefreshIcon, 'RefreshCw');
export const RotateCcw = createIcon(HI_Undo02Icon, 'RotateCcw');
export const Scissors = createIcon(HI_Scissor01Icon, 'Scissors');
export const Search = createIcon(HI_Search01Icon, 'Search');
export const Settings = createIcon(HI_Settings01Icon, 'Settings');
export const ShoppingBag = createIcon(HI_ShoppingBag01Icon, 'ShoppingBag');
export const SlidersHorizontal = createIcon(HI_SlidersHorizontalIcon, 'SlidersHorizontal');
export const Square = createIcon(HI_SquareIcon, 'Square');
export const Star = createIcon(HI_StarIcon, 'Star');
export const StickyNote = createIcon(HI_Note01Icon, 'StickyNote');
export const Sun = createIcon(HI_Sun03Icon, 'Sun');
export const Trash2 = createIcon(HI_Delete02Icon, 'Trash2');
export const Truck = createIcon(HI_DeliveryTruck01Icon, 'Truck');
export const Unlink = createIcon(HI_LinkBackwardIcon, 'Unlink');
export const UserPen = createIcon(HI_UserEdit01Icon, 'UserPen');
export const UserPlus = createIcon(HI_UserAdd01Icon, 'UserPlus');
export const Users = createIcon(HI_UserGroupIcon, 'Users');
export const UtensilsCrossed = createIcon(HI_Restaurant01Icon, 'UtensilsCrossed');
export const Wallet = createIcon(HI_Wallet01Icon, 'Wallet');
export const Wifi = createIcon(HI_Wifi01Icon, 'Wifi');
export const WifiOff = createIcon(HI_WifiDisconnected01Icon, 'WifiDisconnected01Icon');
export const X = createIcon(HI_Cancel01Icon, 'X');
