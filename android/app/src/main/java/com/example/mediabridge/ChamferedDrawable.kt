package com.example.mediabridge

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.Drawable
import kotlin.math.max
import kotlin.math.min

/**
 * Double-layer 45-degree chamfer used by every BLACKPRINT surface.
 *
 * The drawable paints a solid outer path and then a 1px-inset inner path, so
 * the border stays crisp on all screen densities without rounded corners,
 * shadows or gradient fills. It is stateful only for the pressed/focused tint.
 */
class ChamferedDrawable(
    fillColor: Int,
    borderColor: Int,
    cutPx: Float,
    borderPx: Float = 1f,
    pressedColor: Int = fillColor,
) : Drawable() {
    private val fill = fillColor
    private val border = borderColor
    private val pressed = pressedColor
    private val cut = max(cutPx, borderPx)
    private val stroke = max(borderPx, 0.5f)
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val path = Path()
    private var highlighted = false
    private var alphaScale = 255

    override fun isStateful(): Boolean = true

    override fun onStateChange(state: IntArray): Boolean {
        val next = state.contains(android.R.attr.state_pressed) || state.contains(android.R.attr.state_focused)
        if (next != highlighted) {
            highlighted = next
            invalidateSelf()
            return true
        }
        return false
    }

    override fun draw(canvas: Canvas) {
        val bounds = bounds
        if (bounds.isEmpty) return

        setPath(bounds, inset = 0f)
        paint.color = border
        paint.alpha = Color.alpha(border) * alphaScale / 255
        canvas.drawPath(path, paint)

        setPath(bounds, inset = stroke)
        val fillColor = if (highlighted) pressed else fill
        paint.color = fillColor
        paint.alpha = Color.alpha(fillColor) * alphaScale / 255
        canvas.drawPath(path, paint)
    }

    private fun setPath(bounds: Rect, inset: Float) {
        val left = bounds.left + inset
        val top = bounds.top + inset
        val right = bounds.right - inset
        val bottom = bounds.bottom - inset
        // Keep the 45-degree chamfer parallel for the inner layer; the 1px
        // inset then reads as a crisp double-layer border on every edge.
        val chamfer = min(cut, min(right - left, bottom - top) / 2f)
        path.reset()
        path.moveTo(left, top)
        path.lineTo(right - chamfer, top)
        path.lineTo(right, top + chamfer)
        path.lineTo(right, bottom)
        path.lineTo(left + chamfer, bottom)
        path.lineTo(left, bottom - chamfer)
        path.close()
    }

    override fun setAlpha(alpha: Int) {
        alphaScale = alpha.coerceIn(0, 255)
        invalidateSelf()
    }

    override fun setColorFilter(colorFilter: ColorFilter?) {
        paint.colorFilter = colorFilter
        invalidateSelf()
    }

    @Deprecated("Deprecated in API 29")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}
