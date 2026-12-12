/**
 * 设计系统组件出口（13 个，与规范 §5.1 一一对应）
 *
 * C01 Sidebar · C02 TopNav · C03 Toolbar · C04 Segmented · C05 Button · C06 Input/Field
 * C07 SearchField · C08 FilterBar · C09 Panel · C10 Drawer · C11 Modal · C12 Menu · C13 Notice
 */

export { type DshcState, cx, stateAttrs, useDshcId, useFocusTrap, hostHasForeignModal, SrOnly } from './base.tsx'

export {
  Button,
  Field,
  Input,
  Textarea,
  SearchField,
  FilterBar,
  Segmented,
  Menu,
  Notice,
  Slider,
  Progress,
  CardList,
  type ButtonProps,
  type FieldProps,
  type InputProps,
  type TextareaProps,
  type SearchFieldProps,
  type FilterBarProps,
  type FilterChip,
  type SegmentedProps,
  type SegmentedOption,
  type MenuProps,
  type MenuItemSpec,
  type NoticeProps,
  type SliderProps,
  type ProgressProps,
  type CardListProps,
} from './controls.tsx'

export {
  Sidebar,
  TopNav,
  Toolbar,
  Panel,
  Drawer,
  Modal,
  type SidebarProps,
  type NavItem,
  type TopNavProps,
  type ToolbarProps,
  type PanelProps,
  type DrawerProps,
  type ModalProps,
} from './surfaces.tsx'

export { Icon, type NavIconName, type IconProps } from './icons.tsx'

export { Bookshelf, ShelfLegend } from './bookshelf.tsx'
export type { ShelfBook, BookshelfProps } from './bookshelf.tsx'
