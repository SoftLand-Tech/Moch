package com.hermes.pocket.mobile

import android.graphics.Rect
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import java.util.ArrayDeque

/**
 * Walks a live `AccessibilityNodeInfo` tree and produces the exact pruned
 * label-first lines the v3.1 model was trained on. The actual nodes are kept
 * alongside the lines so the relay taps the node it matched rather than
 * guessing coordinates.
 *
 * Privacy: `isPassword` text is never read. The hint/contentDescription is
 * used for the label and the line carries the training tag
 * `(isPassword=true)`.
 */
object ScreenScanner {
  private const val MAX_NODES = 1400
  private const val MAX_DEPTH = 60

  data class Entry(
    val node: AccessibilityNodeInfo,
    val type: String,
    val label: String,
    val line: String,
    val interactive: Boolean,
    val clickable: Boolean,
    val editable: Boolean,
    val checkable: Boolean,
    val password: Boolean,
    val bounds: Rect,
  ) {
    val centerX: Float get() = bounds.centerX().toFloat()
    val centerY: Float get() = bounds.centerY().toFloat()
  }

  data class Result(val entries: List<Entry>, val lines: List<String>, val hasPassword: Boolean)

  private val INTERACTIVE = setOf("Row", "Button", "Switch", "Tab", "FAB", "Input", "Dialog", "ProgressBar")

  fun scan(root: AccessibilityNodeInfo, full: Boolean, maxLines: Int = if (full) 140 else 80): Result {
    val entries = mutableListOf<Entry>()
    val lines = LinkedHashSet<String>()
    val seenKeys = HashSet<String>()
    var hasPassword = false
    var visited = 0

    data class Item(val node: AccessibilityNodeInfo, val depth: Int, val inherited: String?)
    val stack = ArrayDeque<Item>()
    stack.add(Item(root, 0, null))

    while (stack.isNotEmpty() && visited < MAX_NODES) {
      val item = stack.removeLast()
      val node = item.node
      visited++
      if (item.depth <= MAX_DEPTH) {
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        val visible = node.isVisibleToUser && bounds.width() > 0 && bounds.height() > 0
        if (visible) {
          val entry = buildEntry(node, bounds, item.inherited)
          if (entry != null) {
            entries.add(entry)
            if (entry.password) hasPassword = true
            val shouldLine = full || entry.type in INTERACTIVE
            if (shouldLine && (entry.type != "Input" || entry.label.isNotBlank())) {
              val key = entry.line.lowercase()
              if (seenKeys.add(key) && lines.size < maxLines) lines.add(entry.line)
            }
          }
        }
      }
      val childCount = node.childCount
      for (i in childCount - 1 downTo 0) {
        val child = node.getChild(i) ?: continue
        val ownLabel = ownLabelOf(child) ?: item.inherited
        stack.add(Item(child, item.depth + 1, ownLabel))
      }
    }
    return Result(entries, lines.toList(), hasPassword)
  }

  private fun hintOf(node: AccessibilityNodeInfo): String? {
    if (Build.VERSION.SDK_INT < 26) return null
    return try {
      node.hintText?.toString()?.takeIf { it.isNotBlank() }
    } catch (_: Throwable) {
      null
    }
  }

  /** The node's own visible label; never text for password nodes. */
  private fun ownLabelOf(node: AccessibilityNodeInfo): String? {
    val text = node.text?.toString()?.trim().orEmpty()
    val desc = node.contentDescription?.toString()?.trim().orEmpty()
    if (node.isPassword) {
      return desc.ifEmpty { hintOf(node).orEmpty() }.ifEmpty { "Password" }
    }
    return text.ifEmpty { desc }.ifEmpty { hintOf(node).orEmpty() }.takeIf { it.isNotBlank() }
  }

  private fun descendantLabel(node: AccessibilityNodeInfo, limit: Int = 24): String? {
    if (node.isPassword) return null
    val own = ownLabelOf(node)
    if (!own.isNullOrBlank() && !node.isEditable) return own
    var count = 0
    val q = ArrayDeque<AccessibilityNodeInfo>()
    for (i in 0 until node.childCount) node.getChild(i)?.let { q.add(it) }
    while (q.isNotEmpty() && count++ < limit) {
      val child = q.removeFirst()
      val label = ownLabelOf(child)
      if (!label.isNullOrBlank() && !child.isEditable) return label
      for (i in 0 until child.childCount) child.getChild(i)?.let { q.add(it) }
    }
    return null
  }

  private fun buildEntry(node: AccessibilityNodeInfo, bounds: Rect, inherited: String?): Entry? {
    val cls = node.className?.toString().orEmpty()
    val id = node.viewIdResourceName.orEmpty()
    val editable = node.isEditable || cls.contains("EditText") || cls.contains("AutoCompleteTextView")
    val checkable = node.isCheckable || cls.contains("Switch") || cls.contains("CheckBox") || cls.contains("ToggleButton")
    val password = node.isPassword

    var type: String
    var label: String
    when {
      editable -> {
        type = "Input"
        label = if (password) {
          hintOf(node).orEmpty().ifEmpty { superLabel(node, inherited) }.ifEmpty { "Password" }
        } else {
          hintOf(node).orEmpty()
            .ifEmpty { node.contentDescription?.toString()?.trim().orEmpty() }
            .ifEmpty { ownLabelOf(node).orEmpty() }
            .ifEmpty { inherited.orEmpty() }
            .ifEmpty { "Text field" }
        }
      }
      cls.contains("Dialog", ignoreCase = true) || cls.contains("AlertDialog", ignoreCase = true) -> {
        type = "Dialog"
        label = ownLabelOf(node) ?: descendantLabel(node) ?: inherited ?: "Dialog"
      }
      cls.contains("ProgressBar", ignoreCase = true) || cls.contains("SeekBar", ignoreCase = true) -> {
        type = "ProgressBar"
        label = ownLabelOf(node) ?: node.contentDescription?.toString()?.trim().orEmpty().ifEmpty { "Loading" }
      }
      cls.contains("FloatingActionButton", ignoreCase = true) ||
        id.contains("fab", ignoreCase = true) && node.isClickable -> {
        type = "FAB"
        label = ownLabelOf(node) ?: descendantLabel(node) ?: "Action"
      }
      cls.contains("Tab", ignoreCase = true) || (node.isSelected && node.isClickable && !checkable) -> {
        type = "Tab"
        label = ownLabelOf(node) ?: descendantLabel(node) ?: inherited ?: "Tab"
      }
      checkable -> {
        type = "Switch"
        label = ownLabelOf(node) ?: inherited ?: descendantLabel(node) ?: "Switch"
      }
      cls.contains("Button", ignoreCase = true) && (node.isClickable || cls.contains("ImageButton")) -> {
        type = "Button"
        label = ownLabelOf(node) ?: descendantLabel(node) ?: inherited ?: "Button"
      }
      node.isClickable -> {
        type = "Row"
        label = ownLabelOf(node) ?: descendantLabel(node) ?: inherited ?: return null
      }
      cls.contains("ImageView", ignoreCase = true) || cls.contains("ImageButton", ignoreCase = true) -> {
        type = "Icon"
        label = node.contentDescription?.toString()?.trim().orEmpty().ifEmpty { ownLabelOf(node).orEmpty() }
      }
      else -> {
        type = "Text"
        label = ownLabelOf(node) ?: return null
      }
    }
    if (label.isBlank()) return null
    // Strip an accidental type prefix the app itself put in the label.
    val cleanLabel = TargetMatcher.stripTypePrefix(label)
    if (cleanLabel.isBlank()) return null
    val shown = if (type == "Input" && password) "$cleanLabel (isPassword=true)" else cleanLabel
    val line = "- $type: $shown"
    val interactive = node.isClickable || editable || checkable || type in setOf("Button", "Tab", "FAB", "Switch", "Input", "Row")
    return Entry(
      node = node,
      type = type,
      label = cleanLabel,
      line = line,
      interactive = interactive,
      clickable = node.isClickable,
      editable = editable,
      checkable = checkable,
      password = password,
      bounds = bounds,
    )
  }

  private fun superLabel(node: AccessibilityNodeInfo, inherited: String?): String {
    return inherited.orEmpty().ifEmpty { descendantLabel(node).orEmpty() }
  }

  /** Lines for a hidden/secure snapshot. */
  val HIDDEN_LINE = "- FLAG_SECURE: screen content hidden"
}
